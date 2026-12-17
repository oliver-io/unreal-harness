#include "MCPPythonLibrary.h"

#include "Engine/TextureRenderTarget2D.h"
#include "HAL/CriticalSection.h"
#include "HAL/FileManager.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "IImageWrapperModule.h"
#include "ImageCore.h"
#include "ImageUtils.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "Misc/ScopeLock.h"
#include "Modules/ModuleManager.h"
#include "PixelFormat.h"
#include "Tasks/Task.h"
#include "TextureResource.h"

// UMCPPythonLibrary::ExportRenderTargetPngAsync / WaitRenderTargetExports (GAP-143). The other members
// of the class are in MCPPythonLibrary.cpp.
//
// Engine references (UE 5.7), read before writing this file:
//   - Runtime/Engine/Private/KismetRenderingLibrary.cpp:231-293 UKismetRenderingLibrary::ExportRenderTarget
//     (Python's `unreal.RenderingLibrary.export_render_target`): FPaths::Combine(FilePath, FileName),
//     FPaths::ValidatePath, then for a target that is not RTF_RGBA16f
//     `FImageUtils::ExportRenderTarget2DAsPNG(TextureRenderTarget, Buffer)` into a file writer made BEFORE
//     the read (so an old file is truncated at the call).
//   - Runtime/Engine/Private/ImageUtils.cpp:1266-1283 ExportRenderTarget2DAsPNG: `GetRenderTargetImage(TexRT,
//     Image)`, `CompressImage(CompressedData, TEXT("PNG"), Image)`, then
//     `Ar.Serialize(CompressedData.GetData(), CompressedData.GetAllocatedSize())` - the ALLOCATED size: the
//     engine's file carries the buffer's unused tail after the PNG end chunk. The same two calls are made
//     below; `Num()` bytes are written.
//   - ImageUtils.cpp:36-63 GetOrLoadImageWrapperModule: off the game thread CompressImage does not load the
//     ImageWrapper module, it takes it if loaded ("LoadModule needs to be done on the Game thread ... before
//     any thread tries to run this code") - so the game-thread half below loads it.
//   - Runtime/ImageWrapper/Private/Formats/PngImageWrapper.cpp:20-21, :162-165 `GPNGSection`: the PNG
//     wrapper serialises or isolates libpng use itself; encoding on a worker thread is its supported use.
//   - Runtime/Engine/Public/ImageUtils.h:133 CompressImage(TArray64<uint8>&, const TCHAR*, const FImageView&,
//     int32 Quality = 0); :484 GetRenderTargetImage(UTextureRenderTarget*, FImage&).
//   - Runtime/Core/Public/HAL/FileManager.h:107 Delete, :113 Move(Dest, Src, Replace = 1, ...), :122
//     MakeDirectory(Path, Tree); Misc/FileHelper.h:172 SaveArrayToFile(const TArray64<uint8>&, ...).
//   - Runtime/Core/Public/Tasks/Task.h:266 UE::Tasks::Launch(DebugName, Body, Priority = Normal, ...).

namespace
{
	/** Exports whose pixels are read and whose file is not yet under its final name, and what went wrong. */
	struct FMCPExportQueue
	{
		FCriticalSection Lock;
		TArray<FString> InFlight;   // final file names
		TArray<FString> Failures;   // "<final file name>: <why>", handed out once by WaitRenderTargetExports
	};

	FMCPExportQueue& MCPExportQueue()
	{
		static FMCPExportQueue Queue;
		return Queue;
	}

	/** The pixels of a queued picture stay in memory until it is written: no more than this many at once. */
	constexpr int32 MCPMaxExportsInFlight = 4;

	/** How long a call waits for a place in the queue or for the same destination before it refuses. */
	constexpr double MCPExportQueueWaitSeconds = 60.0;

	int32 MCPExportsInFlight(const FString* Destination, TArray<FString>* OutNames = nullptr)
	{
		FMCPExportQueue& Queue = MCPExportQueue();
		FScopeLock Guard(&Queue.Lock);
		if (OutNames)
		{
			*OutNames = Queue.InFlight;
		}
		return Destination ? (Queue.InFlight.Contains(*Destination) ? 1 : 0) : Queue.InFlight.Num();
	}

	/** Worker thread: encode, write beside the destination, rename onto it. */
	void MCPEncodeAndWrite(const TSharedRef<FImage, ESPMode::ThreadSafe>& Image, const FString& FinalName)
	{
		const FString PartName = FinalName + TEXT(".part");
		FString Why;
		TArray64<uint8> CompressedData;
		if (!FImageUtils::CompressImage(CompressedData, TEXT("PNG"), *Image))
		{
			Why = TEXT("the PNG encoder refused the pixels (FImageUtils::CompressImage returned false)");
		}
		else if (CompressedData.Num() <= 0)
		{
			Why = TEXT("the PNG encoder returned no bytes");
		}
		else if (!FFileHelper::SaveArrayToFile(CompressedData, *PartName))
		{
			Why = FString::Printf(TEXT("writing %lld bytes to %s failed"), static_cast<int64>(CompressedData.Num()), *PartName);
		}
		else if (!IFileManager::Get().Move(*FinalName, *PartName, /*Replace*/ true))
		{
			Why = FString::Printf(TEXT("%s was written but could not be renamed onto the destination"), *PartName);
		}
		if (!Why.IsEmpty())
		{
			IFileManager::Get().Delete(*PartName, /*RequireExists*/ false, /*EvenReadOnly*/ true, /*Quiet*/ true);
		}

		FMCPExportQueue& Queue = MCPExportQueue();
		FScopeLock Guard(&Queue.Lock);
		if (!Why.IsEmpty())
		{
			Queue.Failures.Add(FinalName + TEXT(": ") + Why);
		}
		Queue.InFlight.RemoveSingle(FinalName);   // last: "not in flight" means the file is there, or its failure is listed
	}
}

FString UMCPPythonLibrary::ExportRenderTargetPngAsync(UTextureRenderTarget2D* RenderTarget, const FString& FilePath, const FString& FileName)
{
	if (!IsInGameThread())
	{
		return TEXT("error: not called on the game thread");
	}
	if (!RenderTarget)
	{
		return TEXT("error: no render target was given (None)");
	}
	if (FileName.IsEmpty())
	{
		return TEXT("error: the file name is empty");
	}
	const FString FinalName = FPaths::ConvertRelativePathToFull(FPaths::Combine(*FilePath, *FileName));
	FText PathError;
	if (!FPaths::ValidatePath(FinalName, &PathError))
	{
		return FString::Printf(TEXT("error: invalid file path %s: %s"), *FinalName, *PathError.ToString());
	}
	const EPixelFormat Format = RenderTarget->GetFormat();
	if (Format != PF_B8G8R8A8)
	{
		return FString::Printf(TEXT("error: %s has pixel format %s; only PF_B8G8R8A8 targets (RTF_RGBA8, RTF_RGBA8_SRGB) are exported here"),
			*RenderTarget->GetPathName(), GetPixelFormatString(Format));
	}
	if (!RenderTarget->GameThread_GetRenderTargetResource())
	{
		return FString::Printf(TEXT("error: %s has no render resource (it has not been created or was released)"), *RenderTarget->GetPathName());
	}

	// A place in the queue, and never two writers of one destination.
	const double WaitStart = FPlatformTime::Seconds();
	while (MCPExportsInFlight(nullptr) >= MCPMaxExportsInFlight || MCPExportsInFlight(&FinalName) > 0)
	{
		if (FPlatformTime::Seconds() - WaitStart > MCPExportQueueWaitSeconds)
		{
			return FString::Printf(TEXT("error: %d exports still in flight after %.0f s; %s was not queued"),
				MCPExportsInFlight(nullptr), MCPExportQueueWaitSeconds, *FinalName);
		}
		FPlatformProcess::SleepNoStats(0.001f);
	}

	// The worker's encoder call takes the module only if it is loaded (ImageUtils.cpp:45-47).
	FModuleManager::LoadModuleChecked<IImageWrapperModule>(TEXT("ImageWrapper"));

	const TSharedRef<FImage, ESPMode::ThreadSafe> Image = MakeShared<FImage, ESPMode::ThreadSafe>();
	if (!FImageUtils::GetRenderTargetImage(RenderTarget, *Image))
	{
		return FString::Printf(TEXT("error: reading the pixels of %s failed (FImageUtils::GetRenderTargetImage returned false)"), *RenderTarget->GetPathName());
	}

	IFileManager& Files = IFileManager::Get();
	Files.MakeDirectory(*FPaths::GetPath(FinalName), /*Tree*/ true);
	if (Files.FileExists(*FinalName) && !Files.Delete(*FinalName, /*RequireExists*/ false, /*EvenReadOnly*/ true, /*Quiet*/ true))
	{
		return FString::Printf(TEXT("error: the file %s from before could not be deleted; nothing was queued"), *FinalName);
	}

	{
		FMCPExportQueue& Queue = MCPExportQueue();
		FScopeLock Guard(&Queue.Lock);
		Queue.InFlight.Add(FinalName);
	}
	UE::Tasks::Launch(TEXT("MCPExportRenderTargetPng"), [Image, FinalName]()
	{
		MCPEncodeAndWrite(Image, FinalName);
	});
	return FString();
}

FString UMCPPythonLibrary::WaitRenderTargetExports(float TimeLimitSeconds)
{
	const double Limit = FMath::Clamp(static_cast<double>(TimeLimitSeconds), 0.0, 120.0);
	const double WaitStart = FPlatformTime::Seconds();
	TArray<FString> StillInFlight;
	while (MCPExportsInFlight(nullptr, &StillInFlight) > 0 && FPlatformTime::Seconds() - WaitStart < Limit)
	{
		FPlatformProcess::SleepNoStats(0.001f);
	}

	TArray<FString> Failures;
	{
		FMCPExportQueue& Queue = MCPExportQueue();
		FScopeLock Guard(&Queue.Lock);
		Failures = MoveTemp(Queue.Failures);
		Queue.Failures.Reset();
		StillInFlight = Queue.InFlight;
	}
	if (Failures.Num() == 0 && StillInFlight.Num() == 0)
	{
		return FString();
	}
	FString Text = TEXT("error:");
	if (Failures.Num() > 0)
	{
		Text += FString::Printf(TEXT(" %d export(s) failed: %s."), Failures.Num(), *FString::Join(Failures, TEXT("; ")));
	}
	if (StillInFlight.Num() > 0)
	{
		Text += FString::Printf(TEXT(" %d export(s) still in flight after %.1f s: %s."), StillInFlight.Num(), Limit, *FString::Join(StillInFlight, TEXT("; ")));
	}
	return Text;
}
