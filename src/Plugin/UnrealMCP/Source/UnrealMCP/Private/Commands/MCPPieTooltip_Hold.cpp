// pie_tooltip_show / pie_tooltip_hide — put a widget's own tooltip up through the engine's
// spawn path and keep it there for a bounded time. Satellite of MCPPieTooltip.cpp (file map
// there); design in MCPPieTooltip.h.
//
// Engine references (UE 5.7), read before writing this file:
//   - Runtime/Slate/Private/Framework/Application/SlateApplication.cpp:3695-3708:
//     SpawnToolTip(IToolTip, location) = GetCursorUser()->ShowTooltip; CloseToolTip() =
//     GetCursorUser()->CloseTooltip(). :1697-1701: every Slate tick calls
//     FSlateUser::UpdateTooltip for every user. :4049-4057 Get/SetAllowTooltips (cvar
//     Slate.EnableTooltips, :656-663).
//   - Runtime/Slate/Private/Framework/Application/SlateUser.cpp:557-581 ShowTooltip: closes the
//     active tooltip, puts InTooltip->AsWidget() (inside an SWeakWidget) into the user's single
//     tooltip window, prepasses it, places it with CalculateTooltipWindowPosition anchored at the
//     given point, opacity 0, shows the window, stamps SummonTime. It does NOT call OnOpening
//     (UpdateTooltip does, :1303-1307) — HandleShow calls it, as UpdateTooltip would.
//   - SlateUser.cpp:1218-1518 UpdateTooltip, every frame: with tooltips disallowed it closes the
//     tooltip (:1221-1225). Otherwise it looks for a tooltip under the REAL cursor — only while
//     the application is active or that cursor is directly over a Slate window (:1235-1245) —
//     and when what it finds differs from the active tooltip it closes the active one UNLESS
//     "the current tooltip is interactive and we don't have a valid tooltip to replace it"
//     (:1446-1468). A non-interactive tooltip spawned without a real hover is therefore closed
//     on the very next frame, before its fade-in (opacity from SummonTime + 0.15 s delay over
//     0.1 s, :1471-1483, cvars :47-56) ever makes it visible. That is why a plain SpawnToolTip
//     cannot be screenshotted.
//   - The hold: FMCPHeldToolTip wraps the widget's own IToolTip and forwards everything
//     (AsWidget — the very widget Slate shows on a real hover —, content, IsEmpty, OnOpening,
//     OnClosed) except IsInteractive(), which it answers true. UpdateTooltip then keeps it while
//     no real hover offers another tooltip; a real hover over a widget with a tooltip replaces
//     it exactly as it would replace any tooltip (OnClosed tells us). An interactive tooltip is
//     positioned once (:1360-1374), through OnSetInteractiveWindowLocation — FMCPHeldToolTip
//     returns the anchor there, so the window stays where a resting cursor would put it:
//     widget centre + SlateDefs::TooltipOffsetFromMouse (12, 8) (SlateUser.cpp:22). What
//     "interactive" changes beyond that: the tooltip window takes mouse input while it is up
//     (IsWindowHousingInteractiveTooltip, SlateUser.cpp:1530-1538; SlateApplication.cpp:1897)
//     — so a click aimed at the tooltip's own rectangle lands on it. Hence the bounded
//     duration, pie_tooltip_hide, and the release on the next show and at PIE end.
//   - The engine keeps only a TWeakPtr to the active IToolTip (SlateUser.h:313); this file owns
//     the strong reference for the hold's lifetime.

#include "MCPPieTooltip.h"
#include "MCPPieTooltip_Internal.h"
#include "MCPPieInput_Internal.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPPythonLibrary.h"
#include "MCPUnattended.h"

#include "Components/Widget.h"
#include "Containers/Ticker.h"
#include "Editor.h"
#include "Framework/Application/SlateApplication.h"
#include "GenericPlatform/GenericApplication.h"
#include "HAL/PlatformTime.h"
#include "Misc/CoreDelegates.h"
#include "Widgets/IToolTip.h"
#include "Widgets/SWindow.h"

namespace MCPPieTooltip::Internal
{
    /** The widget's own tooltip, reported as interactive so Slate keeps it up (file header). */
    class FMCPHeldToolTip final : public IToolTip
    {
    public:
        FMCPHeldToolTip(const TSharedRef<IToolTip>& InSource, const FVector2D& InAnchor)
            : Source(InSource), Anchor(InAnchor)
        {
        }

        virtual TSharedRef<SWidget> AsWidget() override { return Source->AsWidget(); }
        virtual TSharedRef<SWidget> GetContentWidget() override { return Source->GetContentWidget(); }
        virtual void SetContentWidget(const TSharedRef<SWidget>& InContentWidget) override { Source->SetContentWidget(InContentWidget); }
        virtual void ResetContentWidget() override { Source->ResetContentWidget(); }
        virtual bool IsEmpty() const override { return Source->IsEmpty(); }
        virtual bool IsInteractive() const override { return true; }
        virtual void OnOpening() override
        {
            bOpen = true;
            Source->OnOpening();
        }
        virtual void OnClosed() override
        {
            bOpen = false;
            Source->OnClosed();
        }
        virtual void OnSetInteractiveWindowLocation(FVector2D& InOutDesiredLocation) const override
        {
            InOutDesiredLocation = Anchor;
        }

        bool IsOpen() const { return bOpen; }

    private:
        TSharedRef<IToolTip> Source;
        FVector2D Anchor;
        bool bOpen = false;
    };

    struct FTooltipHoldState
    {
        TSharedPtr<FMCPHeldToolTip> Proxy;
        FString WidgetPath;
        FString Text;
        double ShownAt = 0.0;
        double ExpiresAt = 0.0;
        FTSTicker::FDelegateHandle Ticker;
        bool bDelegatesBound = false;

        FString LastReason;
        FString LastWidgetPath;
        double LastEndedAt = 0.0;
        bool bLastClosedByEngine = false;
    };

    /** Heap-allocated and never destroyed: no Slate widget may be released during static destruction. */
    static FTooltipHoldState& TooltipHold()
    {
        static FTooltipHoldState* State = new FTooltipHoldState();
        return *State;
    }

    /**
     * End the hold. Closes the tooltip only while it is still OURS (the engine calls OnClosed on
     * whatever tooltip it replaces or closes, so IsOpen() is exact). Returns true when a hold
     * existed. bFromTicker: the caller is the hold's ticker, which unregisters itself by
     * returning false.
     */
    static bool ReleaseTooltipHold(const TCHAR* Reason, bool bFromTicker)
    {
        FTooltipHoldState& S = TooltipHold();
        if (!S.Proxy.IsValid())
        {
            return false;
        }
        const bool bWasOpen = S.Proxy->IsOpen();
        if (bWasOpen && FSlateApplication::IsInitialized())
        {
            FSlateApplication::Get().CloseToolTip();
        }
        S.LastReason = bWasOpen ? FString(Reason) : FString(TEXT("closed_by_engine"));
        S.bLastClosedByEngine = !bWasOpen;
        S.LastWidgetPath = S.WidgetPath;
        S.LastEndedAt = FPlatformTime::Seconds();
        S.Proxy.Reset();
        S.WidgetPath.Reset();
        S.Text.Reset();
        if (!bFromTicker && S.Ticker.IsValid())
        {
            FTSTicker::RemoveTicker(S.Ticker);
        }
        S.Ticker.Reset();
        return true;
    }

    static bool TickTooltipHold(float /*DeltaTime*/)
    {
        FTooltipHoldState& S = TooltipHold();
        if (!S.Proxy.IsValid())
        {
            S.Ticker.Reset();
            return false;
        }
        if (!S.Proxy->IsOpen())
        {
            ReleaseTooltipHold(TEXT("closed_by_engine"), /*bFromTicker=*/true);
            return false;
        }
        if (FPlatformTime::Seconds() >= S.ExpiresAt)
        {
            ReleaseTooltipHold(TEXT("expired"), /*bFromTicker=*/true);
            return false;
        }
        return true;
    }

    static void OnTooltipHoldPieEnded(const bool /*bIsSimulating*/)
    {
        ReleaseTooltipHold(TEXT("pie_ended"), /*bFromTicker=*/false);
    }

    static void OnTooltipHoldPreExit()
    {
        ReleaseTooltipHold(TEXT("editor_exit"), /*bFromTicker=*/false);
    }

    TSharedPtr<SWindow> GetHeldToolTipWindow(bool& bOutSettled, double& OutMsUntilSettled, FString& OutHeldText, FString& OutWidgetPath)
    {
        FTooltipHoldState& S = TooltipHold();
        bOutSettled = false;
        OutMsUntilSettled = 0.0;
        if (!S.Proxy.IsValid() || !S.Proxy->IsOpen() || !FSlateApplication::IsInitialized())
        {
            return nullptr;
        }
        const double Age = FPlatformTime::Seconds() - S.ShownAt;
        bOutSettled = Age >= SettleSeconds;
        OutMsUntilSettled = FMath::Max(0.0, (SettleSeconds - Age) * 1000.0);
        OutHeldText = S.Text;
        OutWidgetPath = S.WidgetPath;
        return FSlateApplication::Get().FindWidgetWindow(S.Proxy->AsWidget());
    }

    TSharedPtr<FJsonObject> DescribeHold()
    {
        FTooltipHoldState& S = TooltipHold();
        const double Now = FPlatformTime::Seconds();
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
        const bool bActive = S.Proxy.IsValid() && S.Proxy->IsOpen();
        Obj->SetBoolField(TEXT("active"), bActive);
        if (S.Proxy.IsValid())
        {
            Obj->SetStringField(TEXT("widget_path"), S.WidgetPath);
            Obj->SetStringField(TEXT("text"), S.Text);
            Obj->SetNumberField(TEXT("shown_ms_ago"), FMath::RoundToDouble((Now - S.ShownAt) * 1000.0));
            Obj->SetNumberField(TEXT("expires_in_ms"), FMath::Max(0.0, FMath::RoundToDouble((S.ExpiresAt - Now) * 1000.0)));
            if (!bActive)
            {
                Obj->SetStringField(TEXT("note"), TEXT("Slate closed or replaced the held tooltip (a real hover over another tooltip, or tooltips disabled); the hold ends on the next frame."));
            }
        }
        if (bActive)
        {
            bool bSettled = false;
            double MsUntilSettled = 0.0;
            FString HeldText, HeldPath;
            const TSharedPtr<SWindow> Window = GetHeldToolTipWindow(bSettled, MsUntilSettled, HeldText, HeldPath);
            Obj->SetBoolField(TEXT("settled"), bSettled);
            if (Window.IsValid())
            {
                const FVector2D Pos(Window->GetPositionInScreen());
                const FVector2D Size(Window->GetSizeInScreen());
                Obj->SetObjectField(TEXT("window_screen"), RectJson(Pos.X, Pos.Y, Size.X, Size.Y));
                FVector2D ViewportPos, PixelsPerDesktop;
                if (ScreenToPieViewport(Pos, ViewportPos, PixelsPerDesktop))
                {
                    Obj->SetObjectField(TEXT("window_viewport"), RectJson(ViewportPos.X, ViewportPos.Y, Size.X * PixelsPerDesktop.X, Size.Y * PixelsPerDesktop.Y));
                }
            }
        }
        if (S.LastEndedAt > 0.0)
        {
            TSharedPtr<FJsonObject> Last = MakeShared<FJsonObject>();
            Last->SetStringField(TEXT("reason"), S.LastReason);
            Last->SetStringField(TEXT("widget_path"), S.LastWidgetPath);
            Last->SetNumberField(TEXT("ms_ago"), FMath::RoundToDouble((Now - S.LastEndedAt) * 1000.0));
            Obj->SetObjectField(TEXT("last_ended"), Last);
        }
        else
        {
            Obj->SetField(TEXT("last_ended"), MakeShared<FJsonValueNull>());
        }
        return Obj;
    }
}

namespace MCPPieTooltip
{
    /** Default / bounds of pie_tooltip_show duration_ms (mirrored in the server schema). */
    static constexpr double TooltipDefaultDurationMs = 8000.0;
    static constexpr double TooltipMinDurationMs = 250.0;
    static constexpr double TooltipMaxDurationMs = 60000.0;

    TSharedPtr<FJsonObject> HandleShow(const TSharedPtr<FJsonObject>& Params)
    {
        using namespace MCPPieTooltip::Internal;

        if (!Params.IsValid())
        {
            return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing params"), EMCPErrorCode::InvalidArgument,
                TEXT("Pass widget_name or widget_path."));
        }
        double DurationMs = TooltipDefaultDurationMs;
        Params->TryGetNumberField(TEXT("duration_ms"), DurationMs);
        if (!FMath::IsFinite(DurationMs) || DurationMs < TooltipMinDurationMs || DurationMs > TooltipMaxDurationMs)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("duration_ms %g is out of range [%g, %g]"), DurationMs, TooltipMinDurationMs, TooltipMaxDurationMs),
                EMCPErrorCode::OutOfRange,
                TEXT("duration_ms bounds how long the tooltip is held (default 8000). It also ends with pie_tooltip_hide, the next pie_tooltip_show, or PIE ending."));
        }
        if (!FSlateApplication::IsInitialized())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("No Slate application in this process — there is no tooltip to show"),
                EMCPErrorCode::FeatureDisabled,
                TEXT("Run the editor with a window (not -nullrhi / commandlet)."));
        }
        FSlateApplication& App = FSlateApplication::Get();

        FResolvedWidget Resolved;
        if (TSharedPtr<FJsonObject> Err = ResolveWidget(Params, Resolved))
        {
            return Err;
        }
        UWidget* Widget = Resolved.Widget;

        if (!App.GetAllowTooltips())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Tooltips are disabled in this editor (Slate.EnableTooltips 0 or FSlateApplication::SetAllowTooltips(false)); Slate closes every tooltip each frame"),
                EMCPErrorCode::FeatureDisabled,
                TEXT("Something turned Slate tooltips off for the whole application. Re-enable them (console: Slate.EnableTooltips 1) if that was not deliberate; pie_tooltip_read still reports the tooltip's content."));
        }

        const TSharedPtr<IToolTip> ToolTip = GetSlateToolTip(Widget);
        if (!ToolTip.IsValid() || ToolTip->IsEmpty())
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Widget '%s' has no tooltip to show (%s)"), *Resolved.Path,
                    ToolTip.IsValid() ? TEXT("its Slate tooltip is empty") : TEXT("its Slate widget has no tooltip")),
                EMCPErrorCode::InvalidArgument,
                TEXT("A hover over this widget shows nothing either. `tooltip` in this error is what UMG and Slate hold; a tooltip on a parent or child is shown by naming that widget (pie_tooltip_read's hover.provider_path names the one a hover would use)."));
            Err->SetObjectField(TEXT("tooltip"), DescribeToolTip(Widget));
            return Err;
        }

        if (MCPUnattended::IsPieWindowMinimized())
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                TEXT("The PIE window is minimized: the widget is not laid out on screen, so there is no point to show its tooltip at. Nothing was shown."),
                EMCPErrorCode::EngineBusy,
                TEXT("Restore the PIE window (it need not be focused, in front or on the current virtual desktop)."));
            Err->SetBoolField(TEXT("requires_visible_window"), true);
            return Err;
        }

        const FMCPWidgetGeometry Geo = UMCPPythonLibrary::GetWidgetGeometry(Widget);
        if (!Geo.bLaidOut)
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Widget '%s' is not laid out on screen: %s"), *Resolved.Path, *Geo.Note),
                EMCPErrorCode::EngineBusy,
                TEXT("A tooltip is shown where the cursor rests on the widget; the widget must be on screen. Make it visible (or wait a frame after opening its panel) and retry."));
            Err->SetObjectField(TEXT("geometry"), DescribeGeometry(Widget));
            return Err;
        }

        // Where a cursor resting on the widget's centre would put the tooltip (SlateUser.cpp:22, :1363).
        const FVector2D CursorOffset(12.0, 8.0);
        const FVector2D Center = Geo.ScreenPosition + Geo.ScreenSize * 0.5;
        const FVector2D Anchor = Center + CursorOffset;

        ReleaseTooltipHold(TEXT("replaced"), /*bFromTicker=*/false);

        FTooltipHoldState& S = TooltipHold();
        S.Proxy = MakeShared<FMCPHeldToolTip>(ToolTip.ToSharedRef(), Anchor);
        S.Proxy->OnOpening();
        const TSharedRef<IToolTip> AsToolTip = S.Proxy.ToSharedRef();
        App.SpawnToolTip(AsToolTip, Anchor);

        const TSharedPtr<SWindow> Window = App.FindWidgetWindow(S.Proxy->AsWidget());
        if (!S.Proxy->IsOpen() || !Window.IsValid())
        {
            ReleaseTooltipHold(TEXT("spawn_failed"), /*bFromTicker=*/false);
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Slate did not put the tooltip into a window"),
                EMCPErrorCode::Internal,
                TEXT("FSlateApplication::SpawnToolTip returned without a tooltip window holding the widget. Check the editor log for Slate warnings and retry."));
        }

        // Pin the window now, where the engine pins it on the next frame. ShowTooltip moves the
        // window to the anchor (SlateUser.cpp:573-576) and then calls ShowWindow; on the FIRST show
        // of the user's tooltip window (once per editor launch) SWindow::ShowWindow re-centres an
        // Autosized window with an AutoCenter rule — every tooltip window (SWindow.cpp:1433-1440,
        // MakeToolTipWindow :445-464) — so for one frame it sat at the screen centre and this answer
        // reported that (consumer project pass 32, 2 of 2 launches). The engine's next UpdateTooltip
        // places an interactive tooltip once, at OnSetInteractiveWindowLocation (= Anchor) put
        // through CalculatePopupWindowPosition(…, EPopupLayoutMode::ToolTip) (SlateUser.cpp:1360-1384);
        // doing the same move here makes that next placement a no-op and the answer the real position.
        {
            const FVector2D TipSize(Window->GetDesiredSizeDesktopPixels());
            const FSlateRect AnchorRect(static_cast<float>(Anchor.X), static_cast<float>(Anchor.Y), static_cast<float>(Anchor.X), static_cast<float>(Anchor.Y));
            const FVector2D Pinned(App.CalculatePopupWindowPosition(AnchorRect, TipSize, /*bAutoAdjustForDPIScale=*/false, FVector2D::ZeroVector, Orient_Vertical, EPopupLayoutMode::ToolTip));
            Window->MoveWindowTo(Pinned);
        }

        const double Now = FPlatformTime::Seconds();
        S.ShownAt = Now;
        S.ExpiresAt = Now + DurationMs / 1000.0;
        S.WidgetPath = Resolved.Path;
        S.Text = Widget->ToolTipWidgetDelegate.IsBound() ? FString() : ToolTipTextOf(ToolTip);
        S.Ticker = FTSTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateStatic(&TickTooltipHold), 0.0f);
        if (!S.bDelegatesBound)
        {
            FEditorDelegates::EndPIE.AddStatic(&OnTooltipHoldPieEnded);
            FCoreDelegates::OnPreExit.AddStatic(&OnTooltipHoldPreExit);
            S.bDelegatesBound = true;
        }

        TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
        Result->SetBoolField(TEXT("shown"), true);
        TSharedPtr<FJsonObject> Info = MakeShared<FJsonObject>();
        Info->SetStringField(TEXT("name"), Widget->GetName());
        Info->SetStringField(TEXT("class"), Widget->GetClass()->GetName());
        Info->SetStringField(TEXT("path"), Resolved.Path);
        Info->SetObjectField(TEXT("geometry"), DescribeGeometry(Widget));
        Result->SetObjectField(TEXT("widget"), Info);
        Result->SetObjectField(TEXT("tooltip"), DescribeToolTip(Widget));
        Result->SetStringField(TEXT("text"), S.Text);
        Result->SetObjectField(TEXT("anchor_screen"), PointJson(Anchor.X, Anchor.Y));

        // The window where it was pinned above: size from the prepass ShowTooltip just ran; it may
        // still slide by up to 30 x 5 px while fading in (SlateUser.cpp:1485-1490).
        const FVector2D WinPos(Window->GetPositionInScreen());
        const FVector2D WinSize(Window->GetDesiredSizeDesktopPixels());
        Result->SetObjectField(TEXT("window_screen"), RectJson(WinPos.X, WinPos.Y, WinSize.X, WinSize.Y));
        FVector2D ViewportPos, PixelsPerDesktop;
        if (ScreenToPieViewport(WinPos, ViewportPos, PixelsPerDesktop))
        {
            Result->SetObjectField(TEXT("window_viewport"), RectJson(ViewportPos.X, ViewportPos.Y, WinSize.X * PixelsPerDesktop.X, WinSize.Y * PixelsPerDesktop.Y));
        }
        Result->SetNumberField(TEXT("duration_ms"), DurationMs);
        Result->SetNumberField(TEXT("settle_ms"), SettleSeconds * 1000.0);

        TSharedPtr<FJsonObject> Conditions = MakeShared<FJsonObject>();
        Conditions->SetBoolField(TEXT("app_active"), App.IsActive());
        const TSharedPtr<GenericApplication> Platform = App.GetPlatformApplication();
        Conditions->SetBoolField(TEXT("real_cursor_over_slate_window"), Platform.IsValid() && Platform->IsCursorDirectlyOverSlateWindow());
        Result->SetObjectField(TEXT("engine_conditions"), Conditions);
        Result->SetStringField(TEXT("note"),
            TEXT("Shown through FSlateApplication::SpawnToolTip and held (reported interactive) until duration_ms, pie_tooltip_hide, the next pie_tooltip_show or PIE end. ")
            TEXT("While held its window takes mouse input inside window_viewport. A real hover over another widget with a tooltip replaces it (held_tooltip.last_ended.reason \"closed_by_engine\"). ")
            TEXT("Capture it with pie_tooltip_capture after settle_ms; editor_screenshot and pie_capture_from_pose do not include tooltip windows."));
        return Result;
    }

    TSharedPtr<FJsonObject> HandleHide(const TSharedPtr<FJsonObject>& /*Params*/)
    {
        using namespace MCPPieTooltip::Internal;

        FTooltipHoldState& S = TooltipHold();
        const bool bWasHeld = S.Proxy.IsValid();
        const bool bWasOpen = bWasHeld && S.Proxy->IsOpen();
        const FString Path = S.WidgetPath;
        ReleaseTooltipHold(TEXT("hidden"), /*bFromTicker=*/false);

        TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
        Result->SetBoolField(TEXT("was_held"), bWasHeld);
        Result->SetBoolField(TEXT("closed"), bWasOpen);
        if (bWasHeld)
        {
            Result->SetStringField(TEXT("widget_path"), Path);
        }
        Result->SetObjectField(TEXT("held_tooltip"), DescribeHold());
        return Result;
    }
}
