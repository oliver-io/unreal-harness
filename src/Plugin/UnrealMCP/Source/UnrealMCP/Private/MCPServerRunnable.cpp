#include "MCPServerRunnable.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPBridge.h"
#include "MCPEditorState.h"
#include "MCPWireFraming.h"
#include "Sockets.h"
#include "SocketSubsystem.h"
#include "Interfaces/IPv4/IPv4Address.h"
#include "Dom/JsonObject.h"
#include "Dom/JsonValue.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonWriter.h"
#include "Misc/ScopeLock.h"
#include "HAL/PlatformTime.h"

// The wire contract (plugin protocol 5) is in MCPWireFraming.h: one JSON object per line,
// ended by one line feed, both directions. This file is the socket loop around it. The
// rule it must never break: bytes go to the JSON parser only as a COMPLETE frame — the
// engine's parser asserts (a fatal error) on a string that is cut off after a backslash.

namespace
{
	// A client that connects and never sends is dropped after this long.
	const double FirstByteBudgetSeconds = 5.0;
	// Bytes arrived, no terminator, and then nothing more for this long: the sender is not
	// going to finish the frame. In practice this is a client that does not terminate its
	// commands (an MCP server older than protocol 5, or a hand-written script) — it gets an
	// explicit error instead of the old behaviour of parsing whatever had arrived.
	const double UnterminatedFrameBudgetSeconds = 2.0;
	// A reply the client is not draining is abandoned after this long without progress.
	const double SendStallBudgetSeconds = 30.0;

	/** The uniform error envelope, for failures that never reach a command handler. */
	FString MakeTransportError(const FString& Message, EMCPErrorCode Code, const FString& Hint, const TSharedPtr<FJsonObject>& Result = nullptr)
	{
		const TSharedRef<FJsonObject> Envelope = MakeShared<FJsonObject>();
		Envelope->SetStringField(TEXT("status"), TEXT("error"));
		Envelope->SetStringField(TEXT("error"), Message);
		Envelope->SetStringField(TEXT("error_code"), FMCPCommonUtils::MCPErrorCodeToString(Code));
		if (!Hint.IsEmpty())
		{
			Envelope->SetStringField(TEXT("error_hint"), Hint);
		}
		if (Result.IsValid())
		{
			Envelope->SetObjectField(TEXT("result"), Result);
		}

		FString Out;
		const TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&Out);
		FJsonSerializer::Serialize(Envelope, Writer);
		return Out;
	}

	/**
	 * Send one reply frame, whole. The socket is non-blocking, so a full kernel send buffer
	 * (a multi-megabyte reply the client has not drained yet) surfaces as EWOULDBLOCK —
	 * that is back-pressure, not a failure: wait for writability and continue, bounded by
	 * a no-progress budget. False when the reply could not be completed; the connection
	 * must then be closed, because a truncated frame can never be finished on it.
	 */
	bool SendFrame(FSocket& Socket, const FString& Json)
	{
		TArray<uint8> Bytes;
		MCPWire::EncodeFrame(Json, Bytes);

		int32 TotalBytesSent = 0;
		double LastProgressSeconds = FPlatformTime::Seconds();
		while (TotalBytesSent < Bytes.Num())
		{
			int32 BytesSent = 0;
			if (!Socket.Send(Bytes.GetData() + TotalBytesSent, Bytes.Num() - TotalBytesSent, BytesSent))
			{
				const ESocketErrors SendError = ISocketSubsystem::Get()->GetLastErrorCode();
				if (SendError == SE_EWOULDBLOCK &&
					(FPlatformTime::Seconds() - LastProgressSeconds) < SendStallBudgetSeconds)
				{
					Socket.Wait(ESocketWaitConditions::WaitForWrite, FTimespan::FromMilliseconds(100));
					continue;
				}
				UE_LOG(LogUnrealMCP, Error, TEXT("MCPServerRunnable: Failed to send response after %d/%d bytes - Error code: %d"),
					TotalBytesSent, Bytes.Num(), (int32)SendError);
				return false;
			}

			if (BytesSent > 0)
			{
				LastProgressSeconds = FPlatformTime::Seconds();
				TotalBytesSent += BytesSent;
			}
			else if ((FPlatformTime::Seconds() - LastProgressSeconds) >= SendStallBudgetSeconds)
			{
				UE_LOG(LogUnrealMCP, Error, TEXT("MCPServerRunnable: Response stalled after %d/%d bytes"), TotalBytesSent, Bytes.Num());
				return false;
			}
			else
			{
				Socket.Wait(ESocketWaitConditions::WaitForWrite, FTimespan::FromMilliseconds(100));
			}
		}

		UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Response sent (%d bytes)"), TotalBytesSent);
		return true;
	}
}

FMCPServerRunnable::FMCPServerRunnable(UMCPBridge* InBridge, TSharedPtr<FSocket> InListenerSocket)
    : Bridge(InBridge)
    , ListenerSocket(InListenerSocket)
    , bRunning(true)
{
    UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Created server runnable"));
}

FMCPServerRunnable::~FMCPServerRunnable()
{
    // Note: We don't delete the sockets here as they're owned by the bridge
}

bool FMCPServerRunnable::Init()
{
    return true;
}

uint32 FMCPServerRunnable::Run()
{
    UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Server thread starting..."));

    while (bRunning)
    {
        bool bPending = false;
        if (ListenerSocket->HasPendingConnection(bPending) && bPending)
        {
            ClientSocket = MakeShareable(ListenerSocket->Accept(TEXT("MCPClient")));
            if (ClientSocket.IsValid())
            {
                // Set socket options to improve connection stability
                ClientSocket->SetNoDelay(true);
                int32 SocketBufferSize = 65536;  // 64KB buffer
                ClientSocket->SetSendBufferSize(SocketBufferSize, SocketBufferSize);
                ClientSocket->SetReceiveBufferSize(SocketBufferSize, SocketBufferSize);

                ServeClient(*ClientSocket);

                // Close this connection NOW rather than leaving it open until the next accept replaces the
                // pointer: connection-per-command clients have already closed, and anything else (a dropped
                // idle client, a truncated reply) must see the close promptly.
                ClientSocket->Close();
                ClientSocket.Reset();
            }
            else
            {
                UE_LOG(LogUnrealMCP, Warning, TEXT("MCPServerRunnable: Failed to accept client connection"));
            }
        }

        // Small sleep to prevent tight loop
        FPlatformProcess::Sleep(0.1f);
    }

    UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Server thread stopping"));
    return 0;
}

void FMCPServerRunnable::ServeClient(FSocket& Socket)
{
    uint8 ReceiveBuffer[8192];
    MCPWire::FFrameAccumulator Frames(MCPWire::MaxCommandFrameBytes);
    TArray<uint8> Frame;
    double LastActivitySeconds = FPlatformTime::Seconds();

    while (bRunning)
    {
        // 1. Bytes that do not even START a JSON object are a port PROBE (an HTTP readiness
        //    GET — which has line feeds of its own), not a client: hang up rather than answer
        //    each of its lines, or hold the (single) server thread while it waits for a
        //    reply it will never get.
        const uint8 FirstByte = Frames.FirstSignificantByte();
        if (FirstByte != 0 && FirstByte != '{')
        {
            UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Discarding %d bytes (not an MCP command)"), Frames.NumBuffered());
            return;
        }

        // 2. Run every COMPLETE frame already buffered. Nothing below this block ever parses.
        const MCPWire::EFrameStatus Status = Frames.Poll(Frame);
        if (Status == MCPWire::EFrameStatus::TooLarge)
        {
            UE_LOG(LogUnrealMCP, Warning, TEXT("MCPServerRunnable: Command frame over %d bytes refused"), MCPWire::MaxCommandFrameBytes);
            SendFrame(Socket, MakeTransportError(
                FString::Printf(TEXT("Command frame larger than %d bytes (%d MB) — refused, nothing was run."),
                    MCPWire::MaxCommandFrameBytes, MCPWire::MaxCommandFrameBytes / (1024 * 1024)),
                EMCPErrorCode::InvalidArgument,
                TEXT("One command is one line of JSON ended by a line feed, at most 16 MB. Put large data in a file and pass its path (editor_python_run takes `file`).")));
            return;
        }
        if (Status == MCPWire::EFrameStatus::Ready)
        {
            const bool bKeepConnection = HandleFrame(Socket, Frame);
            // The command may have run for a long time; restart the idle clock so the
            // client has a full budget to read the reply and close.
            LastActivitySeconds = FPlatformTime::Seconds();
            if (!bKeepConnection)
            {
                return;
            }
            continue;
        }

        // 3. No complete frame: wait for more bytes. The accepted socket inherits the listener's NON-BLOCKING mode, and on a
        //    stream socket FSocketBSD::Recv reports "no data yet" (EWOULDBLOCK) as success with
        //    BytesRead == 0, so readability is checked first: only a readable socket that then fails to
        //    yield bytes is a real close.
        if (!Socket.Wait(ESocketWaitConditions::WaitForRead, FTimespan::FromMilliseconds(50)))
        {
            const double IdleSeconds = FPlatformTime::Seconds() - LastActivitySeconds;
            if (FirstByte != 0)
            {
                if (IdleSeconds > UnterminatedFrameBudgetSeconds)
                {
                    UE_LOG(LogUnrealMCP, Warning, TEXT("MCPServerRunnable: %d bytes received with no frame terminator for %.1fs — refusing (unterminated command)"),
                        Frames.NumBuffered(), IdleSeconds);
                    // `result.ready` is for a server that predates protocol 5: its boot gate sends an
                    // (unterminated) mcp_status and waits for `ready` — without it that server would
                    // poll for two minutes and report "editor still initializing". With it, that
                    // server's real command comes through here next and its caller sees THIS error.
                    const TSharedRef<FJsonObject> Mismatch = MakeShared<FJsonObject>();
                    Mismatch->SetBoolField(TEXT("ready"), true);
                    Mismatch->SetNumberField(TEXT("protocol"), MCPEditorState::PluginProtocol);
                    Mismatch->SetBoolField(TEXT("protocol_mismatch"), true);
                    SendFrame(Socket, MakeTransportError(
                        FString::Printf(TEXT("Unterminated command: %d bytes arrived without the line feed that ends a command, so nothing was run. This editor plugin speaks bridge protocol %d: one JSON object per line, ended by a line feed (\\n)."),
                            Frames.NumBuffered(), MCPEditorState::PluginProtocol),
                        EMCPErrorCode::InvalidArgument,
                        TEXT("The sender predates plugin protocol 5. Restart the MCP server from the same checkout as this plugin; a script that talks to the bridge directly must append \"\\n\" to the JSON it sends."),
                        Mismatch));
                    return;
                }
            }
            else if (IdleSeconds > FirstByteBudgetSeconds)
            {
                UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Dropping idle client after %.1fs"), IdleSeconds);
                return;
            }
            continue;
        }

        int32 BytesRead = 0;
        if (!Socket.Recv(ReceiveBuffer, sizeof(ReceiveBuffer), BytesRead))
        {
            // Recv returned false on a READABLE stream socket: a graceful close (recv == 0) or a
            // hard error. (EWOULDBLOCK never lands here — FSocketBSD::Recv reports it as success
            // with zero bytes — and the error code is not reset by a graceful close, so it must
            // not be used to decide whether to keep reading.)
            UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Client disconnected (%d unterminated bytes dropped)"), Frames.NumBuffered());
            return;
        }
        if (BytesRead > 0)
        {
            // Readable but nothing delivered (BytesRead == 0) is a spurious wake-up, not a close.
            LastActivitySeconds = FPlatformTime::Seconds();
            Frames.Append(ReceiveBuffer, BytesRead);
        }
    }
}

bool FMCPServerRunnable::HandleFrame(FSocket& Socket, const TArray<uint8>& Frame)
{
    // The ONE place a command is parsed, and only ever with a complete frame.
    TSharedPtr<FJsonObject> Command;
    FString ParseError;
    if (!MCPWire::ParseFrame(Frame, Command, ParseError))
    {
        UE_LOG(LogUnrealMCP, Warning, TEXT("MCPServerRunnable: Refusing a %d-byte frame: %s"), Frame.Num(), *ParseError);
        return SendFrame(Socket, MakeTransportError(
            FString::Printf(TEXT("Malformed command (%d bytes): %s. Nothing was run."), Frame.Num(), *ParseError),
            EMCPErrorCode::InvalidArgument,
            TEXT("A command is one JSON object {\"type\": ..., \"params\": {...}} on a single line, ended by a line feed.")));
    }

    FString CommandType;
    if (!Command->TryGetStringField(TEXT("type"), CommandType) || CommandType.IsEmpty())
    {
        UE_LOG(LogUnrealMCP, Warning, TEXT("MCPServerRunnable: Missing 'type' field in command"));
        return SendFrame(Socket, MakeTransportError(
            TEXT("Command has no 'type' field. Nothing was run."),
            EMCPErrorCode::InvalidArgument,
            TEXT("A command is {\"type\": \"<command name>\", \"params\": {...}}.")));
    }

    TSharedPtr<FJsonObject> Params;
    const TSharedPtr<FJsonObject>* ParamsField = nullptr;
    if (Command->TryGetObjectField(TEXT("params"), ParamsField) && ParamsField != nullptr && ParamsField->IsValid())
    {
        Params = *ParamsField;
    }
    else
    {
        Params = MakeShared<FJsonObject>();
    }

    // How long the client will wait for this command (top-level `wait_budget_ms`, next to
    // `type` / `params`). The bridge stops waiting for the game thread at that point
    // instead of holding this thread — its only one — behind a reply nobody will read.
    // Absent = no bound.
    double WaitBudgetMs = 0.0;
    Command->TryGetNumberField(TEXT("wait_budget_ms"), WaitBudgetMs);
    const double WaitBudgetSeconds = WaitBudgetMs > 0.0 ? FMath::Max(WaitBudgetMs / 1000.0, 1.0) : 0.0;

    UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Executing command: %s (%d-byte frame)"), *CommandType, Frame.Num());
    const FString Response = Bridge->ExecuteCommand(CommandType, Params, WaitBudgetSeconds);
    UE_LOG(LogUnrealMCP, Verbose, TEXT("MCPServerRunnable: Command executed, response length: %d"), Response.Len());

    return SendFrame(Socket, Response);
}

void FMCPServerRunnable::Stop()
{
    bRunning = false;
}

void FMCPServerRunnable::Exit()
{
}
