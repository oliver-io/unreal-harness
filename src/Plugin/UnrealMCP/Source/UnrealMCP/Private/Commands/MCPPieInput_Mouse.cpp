// See MCPPieInput.cpp for the file map and the engine references (SlateApplication.cpp
// OnMouseDown/OnMouseUp/OnMouseWheel, SceneViewport.cpp) this handler mirrors.
//
// pie_send_mouse — one Slate pointer event (move / pressed / released / click / wheel) at a
// point given in PIE-viewport, PIE-window or desktop pixels.
//
// `pie_instance` (protocol 17) — engine references (UE 5.7), read before writing this part:
//   - Slate/Private/Framework/Application/SlateApplication.cpp:1122-1164 LocateWindowUnderMouse: first the
//     OS window under the REAL cursor (PlatformApplication->GetWindowUnderCursor) if it is one of the
//     given Slate windows — that window alone is hit-tested, even when the point lies outside it — else
//     the windows back to front (child windows first), skipping invisible / minimized ones.
//   - Same file :5237-5283 ProcessMouseButtonDownEvent, :5452-5466 RoutePointerUpEvent, :5643
//     RoutePointerMoveEvent, :6132-6140 RouteMouseWheelOrGestureEvent: the pointer's CAPTOR gets the
//     event when there is one; only otherwise is it hit-tested with LocateWindowUnderMouse(point,
//     GetInteractiveTopLevelWindows(), false, user).
//   - Slate's window order changes only through AddWindow (:1930) and OS activation
//     (ProcessWindowActivatedEvent, :7001 BringWindowToFront); there is no public way to reorder it
//     without activating a window, so this file never reorders it — it refuses instead.

#include "Commands/MCPPieInput.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPPieInput_Internal.h"
#include "MCPUnattended.h"

#include "Framework/Application/SlateApplication.h"
#include "Framework/Application/SlateUser.h"
#include "InputCoreTypes.h"
#include "Input/Events.h"
#include "Layout/Geometry.h"
#include "Layout/WidgetPath.h"
#include "Slate/SceneViewport.h"
#include "Widgets/SViewport.h"
#include "Widgets/SWindow.h"

namespace MCPPieInput
{
    TSharedPtr<FJsonObject> HandleSendMouse(const TSharedPtr<FJsonObject>& Params)
    {
        if (!Params.IsValid())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Missing params"),
                EMCPErrorCode::InvalidArgument,
                TEXT("This handler requires a params object. Pass a JSON object with at minimum the documented required fields for this tool."));
        }

        double X = 0.0, Y = 0.0;
        if (!Params->TryGetNumberField(TEXT("x"), X) || !Params->TryGetNumberField(TEXT("y"), Y))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Missing 'x' and/or 'y' parameters"),
                EMCPErrorCode::InvalidArgument,
                TEXT("Both `x` and `y` are required (numbers), in the space named by `coordinate_space` (default `viewport`: pixels from the top-left of the PIE game viewport — the same pixels as a game-viewport screenshot)."));
        }

        FString EventTypeStr = TEXT("move");
        Params->TryGetStringField(TEXT("event_type"), EventTypeStr);
        const bool bMove = EventTypeStr == TEXT("move");
        const bool bDown = EventTypeStr == TEXT("pressed");
        const bool bUp = EventTypeStr == TEXT("released");
        const bool bClick = EventTypeStr == TEXT("click");
        const bool bWheel = EventTypeStr == TEXT("wheel");
        if (!bMove && !bDown && !bUp && !bClick && !bWheel)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid event_type: %s. Expected: move, pressed, released, click, wheel"), *EventTypeStr),
                EMCPErrorCode::InvalidArgument,
                TEXT("`event_type` must be exactly `move`, `pressed`, `released`, `click` (move + press + release at the point, delivered in one editor tick — the reliable way to actuate a UI button), or `wheel` (move + one mouse-wheel event of `wheel_delta` notches at the point)."));
        }

        // Mouse wheel: `wheel_delta` in notches, the unit the OS delivers (Windows: WM_MOUSEWHEEL
        // delta / 120, WindowsApplication.cpp). Positive = wheel rolled away from the user (a
        // ScrollBox scrolls toward its start: SScrollBox::OnMouseWheel scrolls by -delta),
        // negative = toward the user (toward the end). Fractions are allowed (smooth wheels and
        // touchpads send them); zero is refused — Slate drops a zero-delta wheel event unrouted.
        double WheelDelta = 0.0;
        const bool bHasWheelDelta = Params->TryGetNumberField(TEXT("wheel_delta"), WheelDelta);
        if (bWheel && (!bHasWheelDelta || WheelDelta == 0.0 || !FMath::IsFinite(WheelDelta)))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("event_type 'wheel' needs a non-zero numeric 'wheel_delta'"),
                EMCPErrorCode::InvalidArgument,
                TEXT("`wheel_delta` is in wheel notches: +1 = one notch away from the user (a scroll box moves toward its start / up), -1 = one notch toward the user (toward its end / down). Fractions are allowed; 0 is refused because Slate ignores a zero-delta wheel event."));
        }
        if (!bWheel && bHasWheelDelta)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("'wheel_delta' is only valid with event_type 'wheel' (got '%s')"), *EventTypeStr),
                EMCPErrorCode::InvalidArgument,
                TEXT("Pass event_type:\"wheel\" to send a mouse-wheel event, or drop `wheel_delta`."));
        }

        FString ButtonStr = TEXT("left");
        Params->TryGetStringField(TEXT("button"), ButtonStr);
        FKey MouseButton;
        if (ButtonStr == TEXT("left"))        { MouseButton = EKeys::LeftMouseButton; }
        else if (ButtonStr == TEXT("right"))  { MouseButton = EKeys::RightMouseButton; }
        else if (ButtonStr == TEXT("middle")) { MouseButton = EKeys::MiddleMouseButton; }
        else
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid button: %s. Expected: left, right, middle"), *ButtonStr),
                EMCPErrorCode::InvalidArgument,
                TEXT("`button` must be exactly `left`, `right`, or `middle`."));
        }

        FString Space = TEXT("viewport");
        Params->TryGetStringField(TEXT("coordinate_space"), Space);
        if (Space != TEXT("viewport") && Space != TEXT("window") && Space != TEXT("screen"))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid coordinate_space: %s. Expected: viewport, window, screen"), *Space),
                EMCPErrorCode::InvalidArgument,
                TEXT("`coordinate_space` is `viewport` (default — pixels from the top-left of the PIE game viewport), `window` (pixels from the top-left of the window hosting the PIE viewport, title bar and toolbars included), or `screen` (absolute desktop pixels)."));
        }

        if (!FSlateApplication::IsInitialized())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("No Slate application in this process — mouse input cannot be injected"),
                EMCPErrorCode::FeatureDisabled,
                TEXT("Mouse events are Slate pointer events; a headless editor has no Slate application. Run the editor with a window (or -RenderOffscreen)."));
        }
        FSlateApplication& App = FSlateApplication::Get();

        const FModifierKeysState Modifiers = Internal::ParseModifiers(Params);

        // `pie_instance` (protocol 17) names the PIE world; absent = the first one with a viewport.
        Internal::FPieViewport Pie;
        bool bInstanceGiven = false;
        const TSharedPtr<FJsonObject> InstanceError = Internal::ResolveRequestedPieInstance(Params, Pie, bInstanceGiven);
        if (InstanceError.IsValid())
        {
            return InstanceError;
        }
        const bool bPIEActive = bInstanceGiven || Internal::FindPieViewport(Pie);
        const TSharedPtr<SWindow> PieWindow = (bPIEActive && Pie.HasSlateViewport())
            ? App.FindWidgetWindow(Pie.Widget.ToSharedRef())
            : TSharedPtr<SWindow>();

        // Mouse events are hit-tested against the on-screen geometry of Slate windows, and a
        // minimized window is skipped by that hit test — a click aimed at a minimized PIE
        // viewport would land on whatever editor window is under the point. This is the
        // one input path that needs the PIE window visible (not focused, not in front:
        // Slate hit-tests its own windows, not the OS z-order). Say so; never restore or
        // activate the window to make it work. A named instance is checked on its own window.
        if (bInstanceGiven)
        {
            if (!PieWindow.IsValid())
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("Could not find the window hosting PIE instance %d's viewport. Nothing was sent."), Pie.PieInstance),
                    EMCPErrorCode::WindowNotFound,
                    TEXT("The viewport widget is not attached to a window right now. Retry once pie_get_state shows the session running."));
            }
            if (PieWindow->IsWindowMinimized())
            {
                TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("pie_send_mouse needs a visible window: PIE instance %d's window is minimized, and mouse events are hit-tested against on-screen window geometry. Nothing was sent."), Pie.PieInstance),
                    EMCPErrorCode::EngineBusy,
                    TEXT("Restore that window (it need not be focused or in front), or drive the game without the mouse."));
                Err->SetBoolField(TEXT("requires_visible_window"), true);
                Err->SetBoolField(TEXT("window_minimized"), true);
                Err->SetNumberField(TEXT("pie_instance"), Pie.PieInstance);
                return Err;
            }
        }
        else if (bPIEActive && Space != TEXT("screen") && MCPUnattended::IsPieWindowMinimized())
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                TEXT("pie_send_mouse needs a visible PIE window: it is minimized, and mouse events are hit-tested against on-screen window geometry. Nothing was sent."),
                EMCPErrorCode::EngineBusy,
                TEXT("Restore the PIE window (it need not be focused or in front, and may be on another virtual desktop), or drive the game without the mouse: pie_send_keystrokes and pie_inject_input_action work with the window minimized."));
            Err->SetBoolField(TEXT("requires_visible_window"), true);
            Err->SetBoolField(TEXT("window_minimized"), true);
            return Err;
        }

        // ── Resolve the absolute desktop position ───────────────────────────────
        FVector2D ScreenPos(X, Y);
        TSharedPtr<FJsonObject> ViewportRect;
        if (Space != TEXT("screen"))
        {
            if (!bPIEActive || !Pie.HasSlateViewport())
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("coordinate_space '%s' needs a running PIE session with a game viewport"), *Space),
                    EMCPErrorCode::NotInPie,
                    TEXT("Start PIE (pie_start) first. To click editor UI outside PIE, pass coordinate_space:\"screen\" with absolute desktop pixels."));
            }

            const FGeometry& Geometry = Pie.Widget->GetTickSpaceGeometry();
            const FVector2D AbsPos = FVector2D(Geometry.GetAbsolutePosition());
            const FVector2D AbsSize = FVector2D(Geometry.GetAbsoluteSize());
            const FIntPoint ViewportSize = Pie.SceneViewport->GetSizeXY();

            if (Space == TEXT("viewport"))
            {
                if (ViewportSize.X <= 0 || ViewportSize.Y <= 0 || AbsSize.X <= 0.0 || AbsSize.Y <= 0.0)
                {
                    return FMCPCommonUtils::CreateErrorResponse(
                        TEXT("The PIE viewport has no size yet"),
                        EMCPErrorCode::EngineBusy,
                        TEXT("The game viewport has not been laid out / rendered a frame yet. Wait for PIE to finish starting (pie_get_state) and retry."));
                }
                if (X < 0.0 || Y < 0.0 || X >= ViewportSize.X || Y >= ViewportSize.Y)
                {
                    return FMCPCommonUtils::CreateErrorResponse(
                        FString::Printf(TEXT("Point (%g, %g) is outside the PIE viewport (%d x %d)"), X, Y, ViewportSize.X, ViewportSize.Y),
                        EMCPErrorCode::OutOfRange,
                        TEXT("With coordinate_space:\"viewport\", x must be in [0, width) and y in [0, height) of the game viewport. Read the size from this error, a game-viewport screenshot, or pie_get_state."));
                }
                // Viewport pixels → desktop pixels. The viewport's render size and its
                // on-screen size normally match; scaling by their ratio keeps this
                // correct when they do not (DPI scaling, a fixed-resolution viewport).
                ScreenPos = AbsPos + FVector2D(X / ViewportSize.X * AbsSize.X, Y / ViewportSize.Y * AbsSize.Y);
            }
            else // window
            {
                const TSharedPtr<SWindow> Window = App.FindWidgetWindow(Pie.Widget.ToSharedRef());
                if (!Window.IsValid())
                {
                    return FMCPCommonUtils::CreateErrorResponse(
                        TEXT("Could not find the window hosting the PIE viewport"),
                        EMCPErrorCode::WindowNotFound,
                        TEXT("The PIE viewport widget is not attached to a window right now. Retry, or use coordinate_space:\"viewport\"."));
                }
                ScreenPos = FVector2D(Window->GetPositionInScreen()) + FVector2D(X, Y);
            }

            ViewportRect = MakeShared<FJsonObject>();
            ViewportRect->SetNumberField(TEXT("screen_x"), AbsPos.X);
            ViewportRect->SetNumberField(TEXT("screen_y"), AbsPos.Y);
            ViewportRect->SetNumberField(TEXT("screen_width"), AbsSize.X);
            ViewportRect->SetNumberField(TEXT("screen_height"), AbsSize.Y);
            ViewportRect->SetNumberField(TEXT("width"), ViewportSize.X);
            ViewportRect->SetNumberField(TEXT("height"), ViewportSize.Y);
        }

        // ── Build events exactly as FSlateApplication::OnMouseDown / OnMouseUp do ──
        // (mouse user + the cursor pointer index, so an existing mouse CAPTOR — e.g. a
        // game viewport in game-only input mode — receives them like hardware input).
        const uint32 UserIndex = static_cast<uint32>(App.GetUserIndexForMouse());
        const uint32 PointerIndex = FSlateApplicationBase::CursorPointerIndex;

        static FVector2D LastInjectedPos = FVector2D::ZeroVector;
        static bool bHasLastInjectedPos = false;
        const FVector2D LastPos = bHasLastInjectedPos ? LastInjectedPos : ScreenPos;

        // What is under the point right now (diagnostic: tells a caller WHY a click
        // did or did not reach the game — e.g. an overlay widget or the editor chrome).
        FString WidgetUnderPoint;
        bool bOverPieViewport = false;
        TSharedPtr<SWindow> HitWindow;
        {
            const FWidgetPath Path = App.LocateWindowUnderMouse(ScreenPos, App.GetInteractiveTopLevelWindows(), false, static_cast<int32>(UserIndex));
            if (Path.IsValid())
            {
                WidgetUnderPoint = Path.GetLastWidget()->GetTypeAsString();
                bOverPieViewport = Pie.Widget.IsValid() && Path.ContainsWidget(Pie.Widget.Get());
                HitWindow = Path.GetWindow();
            }
        }

        // Which window Slate will hand the event to: the pointer's captor if any, else the hit test above.
        const TSharedPtr<FSlateUser> SlateUser = App.GetUser(static_cast<int32>(UserIndex));
        const TSharedPtr<SWidget> Captor = SlateUser.IsValid() ? SlateUser->GetPointerCaptor(PointerIndex) : TSharedPtr<SWidget>();
        const TSharedPtr<SWindow> ReceivingWindow = Captor.IsValid() ? App.FindWidgetWindow(Captor.ToSharedRef()) : HitWindow;
        const TCHAR* EventRoute = Captor.IsValid() ? TEXT("mouse_captor") : (HitWindow.IsValid() ? TEXT("hit_test") : TEXT("none"));

        // A named instance: never send blind. The receiving window must be that instance's
        // window (or one of its child windows — a game popup); otherwise refuse, naming both.
        if (bInstanceGiven)
        {
            const bool bReachesTarget = ReceivingWindow.IsValid()
                && (ReceivingWindow == PieWindow || ReceivingWindow->IsDescendantOf(PieWindow));
            if (!bReachesTarget)
            {
                auto WindowText = [](const TSharedPtr<SWindow>& Window)
                {
                    if (!Window.IsValid())
                    {
                        return FString(TEXT("no window"));
                    }
                    const FVector2D WinPos = FVector2D(Window->GetPositionInScreen());
                    const FVector2D WinSize = FVector2D(Window->GetSizeInScreen());
                    return FString::Printf(TEXT("'%s' at (%.0f, %.0f) %.0fx%.0f"),
                        *Window->GetTitle().ToString(), WinPos.X, WinPos.Y, WinSize.X, WinSize.Y);
                };
                const FString Lead = Captor.IsValid()
                    ? FString(TEXT("mouse captured by another window"))
                    : (HitWindow.IsValid() ? FString(TEXT("click point covered by another window")) : FString(TEXT("no window would receive the event at this point")));
                TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("%s: the event at desktop (%.0f, %.0f) would go to %s (%s), not to PIE instance %d's window %s. Nothing was sent."),
                        *Lead, ScreenPos.X, ScreenPos.Y, *WindowText(ReceivingWindow), EventRoute, Pie.PieInstance, *WindowText(PieWindow)),
                    EMCPErrorCode::EngineBusy,
                    TEXT("Slate delivers a pointer event to the mouse captor, else to the frontmost Slate window containing the point (or to the window under the real cursor). Move the other window off the point, end the capture, or click where the target window is uncovered. The harness does not reorder windows: that needs an OS activation the user would see."));
                Err->SetBoolField(TEXT("window_covered"), true);
                Err->SetNumberField(TEXT("pie_instance"), Pie.PieInstance);
                Err->SetStringField(TEXT("event_route"), EventRoute);
                Err->SetNumberField(TEXT("screen_x"), ScreenPos.X);
                Err->SetNumberField(TEXT("screen_y"), ScreenPos.Y);
                if (const TSharedPtr<FJsonObject> TargetObj = Internal::DescribeWindow(PieWindow))
                {
                    Err->SetObjectField(TEXT("pie_window"), TargetObj);
                }
                if (const TSharedPtr<FJsonObject> ReceivingObj = Internal::DescribeWindow(ReceivingWindow))
                {
                    Err->SetObjectField(TEXT("receiving_window"), ReceivingObj);
                }
                if (Pie.SceneViewport && !bMove && !bWheel)
                {
                    Err->SetBoolField(TEXT("viewport_button_down"), Pie.SceneViewport->KeyState(MouseButton));
                }
                return Err;
            }
        }

        bool bHandled = false;
        bool bReleaseForced = false;

        auto SendMove = [&]()
        {
            const FPointerEvent MoveEvent(UserIndex, PointerIndex, ScreenPos, LastPos,
                App.GetPressedMouseButtons(), EKeys::Invalid, 0.0f, Modifiers);
            return App.ProcessMouseMoveEvent(MoveEvent);
        };
        auto SendDown = [&]()
        {
            TSet<FKey> Pressed = App.GetPressedMouseButtons();
            Pressed.Add(MouseButton);
            const FPointerEvent DownEvent(UserIndex, PointerIndex, ScreenPos, ScreenPos,
                Pressed, MouseButton, 0.0f, Modifiers);
            return App.ProcessMouseButtonDownEvent(nullptr, DownEvent);
        };
        auto SendUp = [&]()
        {
            TSet<FKey> Pressed = App.GetPressedMouseButtons();
            Pressed.Remove(MouseButton);
            const FPointerEvent UpEvent(UserIndex, PointerIndex, ScreenPos, ScreenPos,
                Pressed, MouseButton, 0.0f, Modifiers);
            const bool bRouted = App.ProcessMouseButtonUpEvent(UpEvent);

            // A button the GAME saw go down must come back up. Hardware input
            // guarantees that through mouse capture, but FSceneViewport only takes
            // capture on a press while the editor is the foreground application
            // (FSlateApplication::IsActive) — which an agent-driven editor often is
            // not. Without capture the release is hit-tested, and anything that
            // appeared under the point since the press swallows it, leaving the
            // game's button stuck down (no Enhanced Input `Completed`). If the PIE
            // viewport still reports the button down, deliver the release to it.
            if (Pie.SceneViewport && Pie.SceneViewport->KeyState(MouseButton))
            {
                Pie.SceneViewport->OnMouseButtonUp(Pie.SceneViewport->GetCachedGeometry(), UpEvent);
                bReleaseForced = true;
            }
            return bRouted;
        };

        // Wheel: built exactly as FSlateApplication::OnMouseWheel does (mouse user, cursor
        // pointer index, no effecting button, the delta, the modifiers) and handed to
        // ProcessMouseWheelOrGestureEvent — input preprocessors first, then the pointer's
        // CAPTOR if any (e.g. the game viewport in game-only input mode, which forwards it to
        // the PlayerController as MouseWheelAxis / MouseScrollUp|Down), else the widget path
        // hit-tested at the point, bubbling (a ScrollBox under an item handles it).
        auto SendWheel = [&]()
        {
            const FPointerEvent WheelEvent(UserIndex, PointerIndex, ScreenPos, ScreenPos,
                App.GetPressedMouseButtons(), EKeys::Invalid, static_cast<float>(WheelDelta), Modifiers);
            return App.ProcessMouseWheelOrGestureEvent(WheelEvent, nullptr);
        };

        if (bMove)
        {
            bHandled = SendMove();
        }
        else if (bWheel)
        {
            // A real wheel turns where the cursor already is: hover the point first, so
            // widgets that track hover see the same state they would with hardware.
            SendMove();
            bHandled = SendWheel();
        }
        else if (bDown)
        {
            bHandled = SendDown();
        }
        else if (bUp)
        {
            bHandled = SendUp();
        }
        else // click
        {
            SendMove();
            const bool bDownHandled = SendDown();
            const bool bUpHandled = SendUp();
            bHandled = bDownHandled || bUpHandled;
        }

        LastInjectedPos = ScreenPos;
        bHasLastInjectedPos = true;

        TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
        Result->SetNumberField(TEXT("x"), X);
        Result->SetNumberField(TEXT("y"), Y);
        Result->SetStringField(TEXT("coordinate_space"), Space);
        Result->SetNumberField(TEXT("screen_x"), ScreenPos.X);
        Result->SetNumberField(TEXT("screen_y"), ScreenPos.Y);
        Result->SetStringField(TEXT("event_type"), EventTypeStr);
        if (bWheel)
        {
            Result->SetField(TEXT("button"), MakeShared<FJsonValueNull>());
            Result->SetNumberField(TEXT("wheel_delta"), WheelDelta);
        }
        else
        {
            Result->SetStringField(TEXT("button"), ButtonStr);
        }
        Internal::DescribeModifiers(Modifiers, Result);
        Result->SetBoolField(TEXT("handled"), bHandled);
        Result->SetBoolField(TEXT("pie_active"), bPIEActive);
        if (bPIEActive)
        {
            Result->SetNumberField(TEXT("pie_instance"), Pie.PieInstance);
            Result->SetBoolField(TEXT("pie_instance_requested"), bInstanceGiven);
        }
        if (const TSharedPtr<FJsonObject> WindowObj = Internal::DescribeWindow(PieWindow))
        {
            Result->SetObjectField(TEXT("pie_window"), WindowObj);
        }
        if (const TSharedPtr<FJsonObject> ReceivingObj = Internal::DescribeWindow(ReceivingWindow))
        {
            Result->SetObjectField(TEXT("receiving_window"), ReceivingObj);
        }
        Result->SetStringField(TEXT("event_route"), EventRoute);
        Result->SetStringField(TEXT("widget_under_point"), WidgetUnderPoint);
        Result->SetBoolField(TEXT("over_pie_viewport"), bOverPieViewport);
        Result->SetBoolField(TEXT("app_active"), App.IsActive());
        if (bUp || bClick)
        {
            Result->SetBoolField(TEXT("release_forced_to_viewport"), bReleaseForced);
        }
        if (Pie.SceneViewport && !bMove && !bWheel)
        {
            Result->SetBoolField(TEXT("viewport_button_down"), Pie.SceneViewport->KeyState(MouseButton));
        }
        if (ViewportRect.IsValid())
        {
            Result->SetObjectField(TEXT("viewport"), ViewportRect);
        }
        return Result;
    }
}
