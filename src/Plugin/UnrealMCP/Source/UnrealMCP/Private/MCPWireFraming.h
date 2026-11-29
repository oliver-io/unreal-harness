#pragma once

#include "CoreMinimal.h"
#include "Containers/StringConv.h"
#include "Dom/JsonObject.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"

/**
 * Wire framing between the MCP server and this plugin (plugin protocol 5).
 *
 * ONE FRAME = one UTF-8 JSON object on a single line, ended by ONE LINE FEED (0x0A), in
 * both directions. The line feed is the only thing that says "the message is complete":
 *
 *   - A sender guarantees no raw line feed inside the JSON. A JSON string cannot contain
 *     one (it must be written as the two characters `\` `n`), so the only raw line feeds
 *     a serializer can produce are layout between tokens — the plugin strips those from
 *     its replies (EncodeFrame); the server sends compact JSON.
 *   - A receiver buffers bytes until it sees the line feed and only then decodes and
 *     parses, exactly once. It NEVER hands a partial buffer to the JSON parser.
 *
 * Why this is not optional: the engine's JSON reader is not safe on truncated input.
 * `TJsonReader::ParseStringToken` reads the character after a backslash without checking
 * for the end of the buffer, and the buffer reader ASSERTS (`ReaderPos + Num <=
 * ReaderSize`, BufferReader.h) — a fatal error that takes the whole editor down. The old
 * loop parsed every partial buffer ("read until it parses"); a command whose 8191-byte
 * receive chunk ended on a JSON backslash killed the editor that way. ParseFrame also
 * refuses any frame that does not end in `}` before the parser sees it, so a malformed
 * COMPLETE line (`{"a":"x\`) cannot reach that read either.
 *
 * Header-only, no engine state, no sockets: everything here is a pure function of bytes.
 */
namespace MCPWire
{
	/** The frame terminator: one line feed. */
	constexpr uint8 FrameTerminator = 0x0A;

	/** Largest command frame accepted, in bytes (terminator excluded). */
	constexpr int32 MaxCommandFrameBytes = 16 * 1024 * 1024;

	enum class EFrameStatus : uint8
	{
		/** No complete frame buffered yet — read more bytes. */
		NeedMore,
		/** OutFrame holds one complete frame (terminator and surrounding blanks removed). */
		Ready,
		/** More than the frame limit is buffered without a terminator in range. */
		TooLarge,
	};

	inline bool IsBlankByte(uint8 Byte)
	{
		return Byte == ' ' || Byte == '\t' || Byte == '\r' || Byte == '\n';
	}

	/**
	 * Splits a byte stream into line-feed-terminated frames. Bytes after a terminator stay
	 * buffered as the start of the next frame, and every byte is scanned for the
	 * terminator only once.
	 */
	class FFrameAccumulator
	{
	public:
		explicit FFrameAccumulator(int32 InMaxFrameBytes)
			: MaxFrameBytes(InMaxFrameBytes)
		{
		}

		void Append(const uint8* Data, int32 Num)
		{
			if (Data != nullptr && Num > 0)
			{
				Buffer.Append(Data, Num);
			}
		}

		/** Bytes received and not yet handed out as a frame. */
		int32 NumBuffered() const
		{
			return Buffer.Num();
		}

		/**
		 * First buffered byte that is not a blank, or 0 when there is none yet. A command
		 * frame starts with `{`; anything else (an HTTP readiness probe) is not a client.
		 */
		uint8 FirstSignificantByte() const
		{
			for (int32 Index = 0; Index < Buffer.Num(); ++Index)
			{
				if (!IsBlankByte(Buffer[Index]))
				{
					return Buffer[Index];
				}
			}
			return 0;
		}

		/** Extract the next non-blank frame, if a complete one is buffered. */
		EFrameStatus Poll(TArray<uint8>& OutFrame)
		{
			OutFrame.Reset();
			while (true)
			{
				int32 TerminatorIndex = INDEX_NONE;
				for (int32 Index = ScanFrom; Index < Buffer.Num(); ++Index)
				{
					if (Buffer[Index] == FrameTerminator)
					{
						TerminatorIndex = Index;
						break;
					}
				}

				if (TerminatorIndex == INDEX_NONE)
				{
					ScanFrom = Buffer.Num();
					return Buffer.Num() > MaxFrameBytes ? EFrameStatus::TooLarge : EFrameStatus::NeedMore;
				}
				if (TerminatorIndex > MaxFrameBytes)
				{
					return EFrameStatus::TooLarge;
				}

				int32 Begin = 0;
				int32 End = TerminatorIndex;
				while (Begin < End && IsBlankByte(Buffer[Begin]))
				{
					++Begin;
				}
				while (End > Begin && IsBlankByte(Buffer[End - 1]))
				{
					--End;
				}
				if (End > Begin)
				{
					OutFrame.Append(Buffer.GetData() + Begin, End - Begin);
				}

				Buffer.RemoveAt(0, TerminatorIndex + 1);
				ScanFrom = 0;

				if (OutFrame.Num() > 0)
				{
					return EFrameStatus::Ready;
				}
				// A blank line: nothing to run, look at the next one.
			}
		}

	private:
		TArray<uint8> Buffer;
		int32 ScanFrom = 0;
		int32 MaxFrameBytes;
	};

	/**
	 * Decode and parse ONE complete frame (as returned by FFrameAccumulator::Poll).
	 * False with a reason when it is not a JSON object.
	 */
	inline bool ParseFrame(const TArray<uint8>& Frame, TSharedPtr<FJsonObject>& OutObject, FString& OutError)
	{
		OutObject.Reset();
		if (Frame.Num() < 2 || Frame[0] != '{' || Frame.Last() != '}')
		{
			// Checked BEFORE the engine parser runs: its string reader over-reads (and
			// asserts) on text that ends right after a backslash. Text that ends in `}`
			// cannot end there.
			OutError = TEXT("the frame is not a JSON object (it must start with '{' and end with '}')");
			return false;
		}

		const FUTF8ToTCHAR Converted(reinterpret_cast<const ANSICHAR*>(Frame.GetData()), Frame.Num());
		const FString Text = FString::ConstructFromPtrSize(Converted.Get(), Converted.Length());

		TSharedPtr<FJsonObject> Parsed;
		const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Text);
		if (!FJsonSerializer::Deserialize(Reader, Parsed) || !Parsed.IsValid())
		{
			OutError = FString::Printf(TEXT("the frame is not valid JSON: %s"), *Reader->GetErrorMessage());
			return false;
		}

		OutObject = Parsed;
		return true;
	}

	/**
	 * Encode one reply frame: UTF-8, every raw carriage return / line feed removed, one
	 * line feed appended. Removing them cannot change the JSON's meaning — inside a JSON
	 * string those characters are always written escaped, so a raw one is only layout
	 * between tokens (the default JSON writer pretty-prints with CR LF).
	 */
	inline void EncodeFrame(const FString& Json, TArray<uint8>& OutBytes)
	{
		const FTCHARToUTF8 Utf8(*Json);
		const uint8* Source = reinterpret_cast<const uint8*>(Utf8.Get());
		const int32 SourceNum = Utf8.Length();

		OutBytes.Reset(SourceNum + 1);
		for (int32 Index = 0; Index < SourceNum; ++Index)
		{
			const uint8 Byte = Source[Index];
			if (Byte != '\n' && Byte != '\r')
			{
				OutBytes.Add(Byte);
			}
		}
		OutBytes.Add(FrameTerminator);
	}
}
