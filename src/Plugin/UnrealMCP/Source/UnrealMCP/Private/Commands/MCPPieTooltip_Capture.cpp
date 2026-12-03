// pie_tooltip_capture — a PNG of the PIE game viewport with the tooltip window composited where
// it is on screen, plus the tooltip window alone. Satellite of MCPPieTooltip.cpp (file map
// there); design in MCPPieTooltip.h.
//
// Why a capture of its own. A tooltip is a separate top-level window (SWindow::MakeToolTipWindow,
// SlateCore/Private/Widgets/SWindow.cpp:445-464: EWindowType::ToolTip, topmost, autosized,
// EWindowTransparency::PerWindow — one opacity for the whole rectangle). editor_screenshot's PIE
// path PrintWindow()s the PIE window's own HWND (MCPAutomationCommands.cpp HandleTakeScreenshot)
// and pie_capture_from_pose reads the game viewport — neither contains another window.
//
// How. Both images are read back from Slate's renderer with FSlateApplication::TakeScreenshot
// (Slate/Private/Framework/Application/SlateApplication.cpp:4332-4371): it computes the widget's
// rectangle inside its window, asks the renderer to copy that rectangle out of the window's back
// buffer and draws that one window (PrivateDrawWindows → DrawPrepass, which also resizes an
// autosized window, :1336-1341); SlateRHIRenderer.cpp:1318-1362 flushes rendering when the
// screenshot window was drawn, so the pixels are there on return. The OS-level window opacity
// (SWindow::SetOpacity → native window only, SWindow.cpp:1537-1545) is not part of a back
// buffer, so the image shows the tooltip fully drawn; the capture still waits until the held
// tooltip has finished sliding into place (SettleSeconds). The viewport image is the PIE
// window's SViewport rectangle — the game render target plus the UMG layer Slate draws over it.
// The tooltip image is pasted at (tooltip window position − viewport position), both desktop
// pixels; the canvas grows to include a tooltip that extends past the viewport (black there),
// exactly as the separate window would overhang the game on screen.

#include "MCPPieTooltip.h"
#include "MCPPieTooltip_Internal.h"
#include "MCPPieInput_Internal.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPUnattended.h"

#include "Framework/Application/SlateApplication.h"
#include "HAL/FileManager.h"
#include "IImageWrapper.h"
#include "IImageWrapperModule.h"
#include "Layout/WidgetPath.h"
#include "Misc/DateTime.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "Modules/ModuleManager.h"
#include "Slate/SceneViewport.h"
#include "Widgets/SViewport.h"
#include "Widgets/SWindow.h"

namespace MCPPieTooltip::Internal
{
    static bool CaptureTooltipWidget(const TSharedRef<SWidget>& Widget, TArray<FColor>& OutPixels, FIntPoint& OutSize)
    {
        FWidgetPath Validation;
        if (!FSlateApplication::Get().GeneratePathToWidgetUnchecked(Widget, Validation))
        {
            // TakeScreenshot asserts (GeneratePathToWidgetChecked) on a widget it cannot reach.
            return false;
        }
        FIntVector Size(0, 0, 0);
        if (!FSlateApplication::Get().TakeScreenshot(Widget, OutPixels, Size) || Size.X <= 0 || Size.Y <= 0 ||
            OutPixels.Num() < Size.X * Size.Y)
        {
            return false;
        }
        OutSize = FIntPoint(Size.X, Size.Y);
        return true;
    }

    static bool SaveTooltipPng(const TArray<FColor>& Pixels, const FIntPoint& Size, const FString& Path)
    {
        IImageWrapperModule& Module = FModuleManager::LoadModuleChecked<IImageWrapperModule>(TEXT("ImageWrapper"));
        const TSharedPtr<IImageWrapper> Png = Module.CreateImageWrapper(EImageFormat::PNG);
        if (!Png.IsValid() ||
            !Png->SetRaw(Pixels.GetData(), static_cast<int64>(Size.X) * Size.Y * sizeof(FColor), Size.X, Size.Y, ERGBFormat::BGRA, 8))
        {
            return false;
        }
        const TArray64<uint8>& Bytes = Png->GetCompressed();
        return FFileHelper::SaveArrayToFile(Bytes, *Path);
    }

    /** Copy Src (SrcSize) into Canvas (CanvasWidth wide) at (DX, DY), opaque. */
    static void BlitTooltipPixels(TArray<FColor>& Canvas, int32 CanvasWidth, const TArray<FColor>& Src, const FIntPoint& SrcSize, int32 DX, int32 DY)
    {
        for (int32 Y = 0; Y < SrcSize.Y; ++Y)
        {
            FColor* Row = Canvas.GetData() + static_cast<int64>(DY + Y) * CanvasWidth + DX;
            const FColor* SrcRow = Src.GetData() + static_cast<int64>(Y) * SrcSize.X;
            for (int32 X = 0; X < SrcSize.X; ++X)
            {
                Row[X] = SrcRow[X];
                Row[X].A = 255;
            }
        }
    }
}

namespace MCPPieTooltip
{
    TSharedPtr<FJsonObject> HandleCapture(const TSharedPtr<FJsonObject>& Params)
    {
        using namespace MCPPieTooltip::Internal;

        FString Directory, Filename;
        if (Params.IsValid())
        {
            Params->TryGetStringField(TEXT("directory"), Directory);
            Params->TryGetStringField(TEXT("filename"), Filename);
        }
        if (Filename.Contains(TEXT("/")) || Filename.Contains(TEXT("\\")) || Filename.Contains(TEXT("..")))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("filename '%s' must be a bare file name"), *Filename),
                EMCPErrorCode::InvalidArgument,
                TEXT("Put the folder in `directory`; `filename` is a name without path separators (\".png\" is added when missing)."));
        }
        if (!FSlateApplication::IsInitialized())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("No Slate application in this process — nothing is drawn to capture"),
                EMCPErrorCode::FeatureDisabled,
                TEXT("Run the editor with a window (not -nullrhi / commandlet)."));
        }
        FSlateApplication& App = FSlateApplication::Get();

        MCPPieInput::Internal::FPieViewport Pie;
        if (!MCPPieInput::Internal::FindPieViewport(Pie) || !Pie.HasSlateViewport())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("No PIE game viewport to capture"),
                EMCPErrorCode::NotInPie,
                TEXT("Start PIE (pie_start), show a tooltip with pie_tooltip_show, then capture."));
        }
        if (MCPUnattended::IsPieWindowMinimized())
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                TEXT("The PIE window is minimized: Slate does not draw it, so there is nothing to read back. Nothing was written."),
                EMCPErrorCode::EngineBusy,
                TEXT("Restore the PIE window (it need not be focused, in front or on the current virtual desktop)."));
            Err->SetBoolField(TEXT("requires_visible_window"), true);
            return Err;
        }

        bool bSettled = false;
        double MsUntilSettled = 0.0;
        FString HeldText, HeldPath;
        TSharedPtr<SWindow> TipWindow = GetHeldToolTipWindow(bSettled, MsUntilSettled, HeldText, HeldPath);
        FString Source = TEXT("held");
        if (!TipWindow.IsValid())
        {
            // No held tooltip: one the engine is showing on its own (a real hover) is captured too.
            for (const TSharedRef<SWindow>& Candidate : App.GetTopLevelWindows())
            {
                if (Candidate->GetType() == EWindowType::ToolTip && Candidate->IsVisible() && Candidate->GetOpacity() > 0.0f)
                {
                    TipWindow = Candidate;
                    Source = TEXT("engine");
                    bSettled = Candidate->GetOpacity() >= 1.0f;
                    MsUntilSettled = bSettled ? 0.0 : SettleSeconds * 1000.0;
                    break;
                }
            }
        }
        if (!TipWindow.IsValid())
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                TEXT("No tooltip is shown — there is no tooltip window to capture"),
                EMCPErrorCode::WindowNotFound,
                TEXT("Call pie_tooltip_show first (held_tooltip.last_ended says why an earlier one ended: expired, hidden, pie_ended, closed_by_engine when a real hover replaced it)."));
            Err->SetObjectField(TEXT("held_tooltip"), DescribeHold());
            return Err;
        }
        if (!bSettled)
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                TEXT("The tooltip is still sliding into place (engine fade-in); nothing was written"),
                EMCPErrorCode::EngineBusy,
                TEXT("Retry after retry_after_ms."));
            Err->SetNumberField(TEXT("retry_after_ms"), FMath::CeilToDouble(MsUntilSettled) + 50.0);
            return Err;
        }

        TArray<FColor> ViewportPixels, TipPixels;
        FIntPoint ViewportSize(0, 0), TipSize(0, 0);
        if (!CaptureTooltipWidget(Pie.Widget.ToSharedRef(), ViewportPixels, ViewportSize))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Slate returned no pixels for the PIE game viewport"),
                EMCPErrorCode::EngineBusy,
                TEXT("The viewport is not reachable or not drawable right now (window mid-resize or hidden). Retry; pie_get_state reports the PIE window."));
        }
        if (!CaptureTooltipWidget(TipWindow.ToSharedRef(), TipPixels, TipSize))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Slate returned no pixels for the tooltip window"),
                EMCPErrorCode::EngineBusy,
                TEXT("The tooltip window closed or was not drawn this frame. pie_tooltip_read's held_tooltip says whether it is still up; show it again and retry."));
        }

        const FVector2D ViewportPos(Pie.Widget->GetTickSpaceGeometry().GetAbsolutePosition());
        const FVector2D TipPos(TipWindow->GetPositionInScreen());
        const int32 OffsetX = FMath::RoundToInt32(TipPos.X - ViewportPos.X);
        const int32 OffsetY = FMath::RoundToInt32(TipPos.Y - ViewportPos.Y);
        const int32 MinX = FMath::Min(0, OffsetX);
        const int32 MinY = FMath::Min(0, OffsetY);
        const int32 CanvasW = FMath::Max(ViewportSize.X, OffsetX + TipSize.X) - MinX;
        const int32 CanvasH = FMath::Max(ViewportSize.Y, OffsetY + TipSize.Y) - MinY;
        if (CanvasW <= 0 || CanvasH <= 0 || CanvasW > 16384 || CanvasH > 16384)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Composite would be %d x %d px — the tooltip window is far from the viewport"), CanvasW, CanvasH),
                EMCPErrorCode::OutOfRange,
                TEXT("The tooltip window is not near the PIE viewport (it may belong to another editor window). Show it with pie_tooltip_show and capture again."));
        }

        TArray<FColor> Canvas;
        Canvas.Init(FColor(0, 0, 0, 255), CanvasW * CanvasH);
        BlitTooltipPixels(Canvas, CanvasW, ViewportPixels, ViewportSize, -MinX, -MinY);
        BlitTooltipPixels(Canvas, CanvasW, TipPixels, TipSize, OffsetX - MinX, OffsetY - MinY);
        for (FColor& Px : TipPixels)
        {
            Px.A = 255;
        }

        if (Directory.IsEmpty())
        {
            Directory = FPaths::ScreenShotDir();
        }
        if (Filename.IsEmpty())
        {
            Filename = FString::Printf(TEXT("MCP_Tooltip_%s"), *FDateTime::Now().ToString(TEXT("%Y%m%d_%H%M%S")));
        }
        if (Filename.EndsWith(TEXT(".png"), ESearchCase::IgnoreCase))
        {
            Filename.LeftChopInline(4);
        }
        const FString FullDir = FPaths::ConvertRelativePathToFull(Directory);
        IFileManager::Get().MakeDirectory(*FullDir, /*Tree=*/true);
        const FString CompositePath = FPaths::Combine(FullDir, Filename + TEXT(".png"));
        const FString TipPath = FPaths::Combine(FullDir, Filename + TEXT("_tooltip.png"));
        if (!SaveTooltipPng(Canvas, FIntPoint(CanvasW, CanvasH), CompositePath) || !SaveTooltipPng(TipPixels, TipSize, TipPath))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Could not write '%s' / '%s'"), *CompositePath, *TipPath),
                EMCPErrorCode::Internal,
                TEXT("Check that the directory is writable."));
        }

        TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
        Result->SetStringField(TEXT("status"), TEXT("captured"));
        Result->SetStringField(TEXT("path"), CompositePath);
        Result->SetStringField(TEXT("tooltip_path"), TipPath);
        Result->SetStringField(TEXT("source"), Source);
        if (Source == TEXT("held"))
        {
            Result->SetStringField(TEXT("widget_path"), HeldPath);
            Result->SetStringField(TEXT("text"), HeldText);
        }
        TSharedPtr<FJsonObject> ImageSize = MakeShared<FJsonObject>();
        ImageSize->SetNumberField(TEXT("w"), CanvasW);
        ImageSize->SetNumberField(TEXT("h"), CanvasH);
        Result->SetObjectField(TEXT("image_size"), ImageSize);
        Result->SetObjectField(TEXT("viewport_in_image"), RectJson(-MinX, -MinY, ViewportSize.X, ViewportSize.Y));
        Result->SetObjectField(TEXT("tooltip_in_image"), RectJson(OffsetX - MinX, OffsetY - MinY, TipSize.X, TipSize.Y));
        Result->SetObjectField(TEXT("tooltip_screen"), RectJson(TipPos.X, TipPos.Y, TipSize.X, TipSize.Y));
        FVector2D TipViewport, PixelsPerDesktop;
        if (ScreenToPieViewport(TipPos, TipViewport, PixelsPerDesktop))
        {
            Result->SetObjectField(TEXT("tooltip_viewport"), RectJson(TipViewport.X, TipViewport.Y, TipSize.X * PixelsPerDesktop.X, TipSize.Y * PixelsPerDesktop.Y));
        }
        Result->SetBoolField(TEXT("tooltip_inside_viewport"),
            OffsetX >= 0 && OffsetY >= 0 && OffsetX + TipSize.X <= ViewportSize.X && OffsetY + TipSize.Y <= ViewportSize.Y);
        const FIntPoint RenderPixels = Pie.SceneViewport->GetSizeXY();
        TSharedPtr<FJsonObject> ViewportPixelsJson = MakeShared<FJsonObject>();
        ViewportPixelsJson->SetNumberField(TEXT("w"), RenderPixels.X);
        ViewportPixelsJson->SetNumberField(TEXT("h"), RenderPixels.Y);
        Result->SetObjectField(TEXT("pie_viewport_pixels"), ViewportPixelsJson);
        Result->SetStringField(TEXT("note"),
            TEXT("Composite of two Slate renderer read-backs (the PIE game viewport incl. its UMG layer, and the tooltip window) placed by their desktop positions; ")
            TEXT("image pixels are desktop pixels (equal to pie_viewport_pixels unless DPI scaling differs). Canvas outside the viewport is black. ")
            TEXT("The held tooltip stays up — pie_tooltip_hide when done."));
        return Result;
    }
}
