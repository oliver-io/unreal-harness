#include "Commands/MCPPieInput.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPUnattended.h"

#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "Engine/World.h"
#include "Framework/Application/SlateApplication.h"
#include "Framework/Commands/InputBindingManager.h"
#include "Framework/Commands/InputChord.h"
#include "Framework/Commands/UIAction.h"
#include "Framework/Commands/UICommandInfo.h"
#include "Framework/Commands/UICommandList.h"
#include "GenericPlatform/GenericApplication.h" // EModifierKey::FromBools
#include "Kismet2/DebuggerCommands.h"            // FPlayWorldCommands (the editor's play-session shortcuts)
#include "GameFramework/PlayerController.h"
#include "InputCoreTypes.h"
#include "InputKeyEventArgs.h"
#include "Input/Events.h"
#include "Layout/Geometry.h"
#include "Layout/WidgetPath.h"
#include "Slate/SceneViewport.h"
#include "Widgets/SViewport.h"
#include "Widgets/SWindow.h"

// Engine references (UE 5.7), read before writing this file:
//   - Slate/Private/Framework/Application/SlateApplication.cpp
//       OnKeyDown            → FKeyEvent(Key, Modifiers, GetUserIndexForKeyboard(), bRepeat, CharCode, KeyCode)
//                              → ProcessKeyDownEvent: InputPreProcessors first, then the user's focus path.
//       OnMouseDown/OnMouseUp → FPointerEvent(GetUserIndexForMouse(), CursorPointerIndex, Pos, LastPos,
//                              PressedMouseButtons, Button, 0, Modifiers) → ProcessMouseButton{Down,Up}Event:
//                              InputPreProcessors first, then the pointer's CAPTOR if any, else a hit-test.
//   - Engine/Private/Slate/SceneViewport.cpp — FSceneViewport::OnKeyDown / OnMouseButtonDown / OnMouseButtonUp
//       forward to UGameViewportClient::InputKey → APlayerController::InputKey (Enhanced Input).
//       OnMouseButtonDown only takes mouse CAPTURE when FSlateApplication::IsActive() (the editor is the
//       foreground application); without capture the matching release is hit-tested like any other event.
//   - Editor/UnrealEd/Private/PlayLevel.cpp, Editor/LevelEditor/Private/SLevelViewport.cpp — in-game UMG
//       (SGameLayerManager) is a CHILD of the PIE SViewport in both PIE-window and PIE-in-viewport modes,
//       so "focus is inside the game" == "the focus path contains the PIE viewport widget".

namespace
{
    struct FPieViewport
    {
        UWorld* World = nullptr;
        UGameViewportClient* Client = nullptr;
        FSceneViewport* SceneViewport = nullptr;
        TSharedPtr<SViewport> Widget;

        bool HasSlateViewport() const { return SceneViewport != nullptr && Widget.IsValid(); }
    };

    /** The first PIE world that owns a game viewport (a dedicated-server PIE world has none). */
    bool FindPieViewport(FPieViewport& Out)
    {
        if (!GEditor || !GEditor->IsPlaySessionInProgress() || !GEngine)
        {
            return false;
        }
        bool bFoundWorld = false;
        for (const FWorldContext& Context : GEngine->GetWorldContexts())
        {
            if (Context.WorldType != EWorldType::PIE || !Context.World())
            {
                continue;
            }
            if (!bFoundWorld)
            {
                Out.World = Context.World();
                bFoundWorld = true;
            }
            if (UGameViewportClient* Client = Context.GameViewport)
            {
                Out.World = Context.World();
                Out.Client = Client;
                Out.SceneViewport = Client->GetGameViewport();
                Out.Widget = Client->GetGameViewportWidget();
                return true;
            }
        }
        return bFoundWorld;
    }

    FModifierKeysState ParseModifiers(const TSharedPtr<FJsonObject>& Params)
    {
        bool bShift = false, bCtrl = false, bAlt = false, bCmd = false;
        const TSharedPtr<FJsonObject>* ModifiersObj = nullptr;
        if (Params->TryGetObjectField(TEXT("modifiers"), ModifiersObj) && ModifiersObj && ModifiersObj->IsValid())
        {
            (*ModifiersObj)->TryGetBoolField(TEXT("shift"), bShift);
            (*ModifiersObj)->TryGetBoolField(TEXT("ctrl"), bCtrl);
            (*ModifiersObj)->TryGetBoolField(TEXT("alt"), bAlt);
            (*ModifiersObj)->TryGetBoolField(TEXT("cmd"), bCmd);
        }
        return FModifierKeysState(
            bShift, bShift,   // left / right shift
            bCtrl, bCtrl,     // left / right control
            bAlt, bAlt,       // left / right alt
            bCmd, bCmd,       // left / right command
            false);           // caps lock
    }

    void DescribeModifiers(const FModifierKeysState& Modifiers, const TSharedPtr<FJsonObject>& Result)
    {
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
        Obj->SetBoolField(TEXT("shift"), Modifiers.IsShiftDown());
        Obj->SetBoolField(TEXT("ctrl"), Modifiers.IsControlDown());
        Obj->SetBoolField(TEXT("alt"), Modifiers.IsAltDown());
        Obj->SetBoolField(TEXT("cmd"), Modifiers.IsCommandDown());
        Result->SetObjectField(TEXT("modifiers"), Obj);
    }

    /** Is the user's keyboard focus on the PIE viewport or on a widget inside it (in-game UI)? */
    bool IsFocusInsideViewport(const TSharedPtr<SViewport>& ViewportWidget, uint32 UserIndex)
    {
        if (!ViewportWidget.IsValid())
        {
            return false;
        }
        FSlateApplication& App = FSlateApplication::Get();
        const TSharedPtr<SWidget> Focused = App.GetUserFocusedWidget(UserIndex);
        if (!Focused.IsValid())
        {
            return false;
        }
        const SWidget* ViewportRaw = ViewportWidget.Get();
        if (Focused.Get() == ViewportRaw)
        {
            return true;
        }
        FWidgetPath Path;
        return App.GeneratePathToWidgetUnchecked(Focused.ToSharedRef(), Path) && Path.ContainsWidget(ViewportRaw);
    }

    FString FocusedWidgetType(uint32 UserIndex)
    {
        const TSharedPtr<SWidget> Focused = FSlateApplication::Get().GetUserFocusedWidget(UserIndex);
        return Focused.IsValid() ? Focused->GetTypeAsString() : FString();
    }

    bool InjectKeyViaPlayerController(const FPieViewport& Pie, const FKey& Key, bool bPressed)
    {
        APlayerController* PC = Pie.World ? Pie.World->GetFirstPlayerController() : nullptr;
        if (!PC)
        {
            return false;
        }
        const FInputKeyEventArgs KeyArgs = FInputKeyEventArgs::CreateSimulated(Key, bPressed ? IE_Pressed : IE_Released, 1.0f);
        PC->InputKey(KeyArgs);
        return true;
    }

    bool SendSlateKey(const FKey& Key, const FModifierKeysState& Modifiers, uint32 UserIndex, bool bPressed)
    {
        // Same construction as FSlateApplication::OnKeyDown: real key/char codes so
        // widgets that inspect them behave as they do for a hardware key.
        const uint32* KeyCodePtr = nullptr;
        const uint32* CharCodePtr = nullptr;
        FInputKeyManager::Get().GetCodesFromKey(Key, KeyCodePtr, CharCodePtr);
        const uint32 KeyCode = KeyCodePtr ? *KeyCodePtr : 0;
        const uint32 CharCode = CharCodePtr ? *CharCodePtr : 0;

        const FKeyEvent KeyEvent(Key, Modifiers, UserIndex, /*bInIsRepeat=*/false, CharCode, KeyCode);
        return bPressed
            ? FSlateApplication::Get().ProcessKeyDownEvent(KeyEvent)
            : FSlateApplication::Get().ProcessKeyUpEvent(KeyEvent);
    }

    // ── The editor's play-session shortcuts (why Escape ends PIE) ────────────
    //
    // Engine references (UE 5.7):
    //   - Editor/UnrealEd/Private/Kismet2/DebuggerCommands.cpp
    //       UI_COMMAND(StopPlaySession, "Stop", …, FInputChord(EKeys::Escape))  — the default chord
    //       FPlayWorldCommands::BindGlobalPlayWorldCommands maps it (and Pause, Step, …) into the
    //       single shared list FPlayWorldCommands::GlobalPlayWorldActions.
    //   - Every route a key down can take during PIE consults that ONE list:
    //       UGameViewportClient::InputKey → OnGameViewportInputKey → UEditorEngine::ProcessDebuggerCommands
    //         (Runtime/Engine/Private/GameViewportClient.cpp, Editor/UnrealEd/Private/PlayLevel.cpp) —
    //         BEFORE the PlayerController is offered the key;
    //       SLevelViewport::OnKeyDown (PIE in the level viewport);
    //       SGlobalPlayWorldActions::OnKeyDown (the PIE window's content wrapper);
    //       FMainFrameActionCallbacks::OnUnhandledKeyDownEvent (keys nothing else handled).
    //   - FUICommandList::ConditionalProcessCommandBindings executes a command only if the list has
    //     an FUIAction mapped for it.
    //
    // So a Slate-injected Escape stops PIE exactly as a hardware Escape does, and the
    // game never sees it. To deliver a key to the game ONLY, the action mapped for the
    // matching command is taken out of that list for the duration of the one
    // synchronous ProcessKeyDownEvent call and put back immediately after. Nothing
    // is persisted, no user key binding changes, and no other key event can be
    // processed in between (same thread, same call stack).

    /** The mapped play-session command whose ACTIVE chord is this key + modifiers, or null. */
    TSharedPtr<FUICommandInfo> FindPlayWorldCommandForKey(const FKey& Key, const FModifierKeysState& Modifiers)
    {
        if (!FPlayWorldCommands::IsRegistered() || !FPlayWorldCommands::GlobalPlayWorldActions.IsValid())
        {
            return nullptr;
        }
        const FInputChord Chord(Key, EModifierKey::FromBools(
            Modifiers.IsControlDown(), Modifiers.IsAltDown(), Modifiers.IsShiftDown(), Modifiers.IsCommandDown()));
        if (!Chord.IsValidChord())
        {
            return nullptr;
        }
        const TSharedPtr<FUICommandInfo> Command = FInputBindingManager::Get().FindCommandInContext(
            FPlayWorldCommands::Get().GetContextName(), Chord, /*bCheckDefault=*/false);
        if (!Command.IsValid() || !Command->HasActiveChord(Chord))
        {
            return nullptr;
        }
        return FPlayWorldCommands::GlobalPlayWorldActions->IsActionMapped(Command) ? Command : nullptr;
    }

    /** While alive, the given play-session command has no action mapped (so it cannot execute). */
    struct FScopedPlayWorldCommandSuppression
    {
        explicit FScopedPlayWorldCommandSuppression(const TSharedPtr<FUICommandInfo>& InCommand)
            : Command(InCommand)
        {
            if (!Command.IsValid() || !FPlayWorldCommands::GlobalPlayWorldActions.IsValid())
            {
                return;
            }
            if (const FUIAction* Existing = FPlayWorldCommands::GlobalPlayWorldActions->GetActionForCommand(Command))
            {
                SavedAction = *Existing;
                FPlayWorldCommands::GlobalPlayWorldActions->UnmapAction(Command);
                bSuppressed = true;
            }
        }

        ~FScopedPlayWorldCommandSuppression()
        {
            if (bSuppressed && FPlayWorldCommands::GlobalPlayWorldActions.IsValid())
            {
                FPlayWorldCommands::GlobalPlayWorldActions->MapAction(Command, SavedAction);
            }
        }

        bool IsSuppressed() const { return bSuppressed; }

    private:
        TSharedPtr<FUICommandInfo> Command;
        FUIAction SavedAction;
        bool bSuppressed = false;
    };
}

namespace MCPPieInput
{
    TSharedPtr<FJsonObject> HandleSendKey(const TSharedPtr<FJsonObject>& Params)
    {
        if (!Params.IsValid())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Missing params"),
                EMCPErrorCode::InvalidArgument,
                TEXT("This handler requires a params object. Pass a JSON object with at minimum the documented required fields for this tool."));
        }

        FString KeyString;
        if (!Params->TryGetStringField(TEXT("key"), KeyString))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Missing 'key' parameter"),
                EMCPErrorCode::InvalidArgument,
                TEXT("`key` is required (string, an Unreal FKey name — e.g. `W`, `SpaceBar`, `LeftShift`, `Escape`). Use the engine's FKey string form. Check EKeys in the engine source for the full enumeration."));
        }

        FString EventTypeStr;
        if (!Params->TryGetStringField(TEXT("event_type"), EventTypeStr))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Missing 'event_type' parameter"),
                EMCPErrorCode::InvalidArgument,
                TEXT("`event_type` is required (string). Valid values: `pressed`, `released`. A press-and-release pair requires two events."));
        }
        if (EventTypeStr != TEXT("pressed") && EventTypeStr != TEXT("released"))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid event_type: %s. Expected: pressed, released"), *EventTypeStr),
                EMCPErrorCode::InvalidArgument,
                TEXT("`event_type` must be exactly `pressed` or `released` (case-sensitive). To simulate a tap, send `pressed` then `released`."));
        }
        const bool bPressed = EventTypeStr == TEXT("pressed");

        if (KeyString.Len() >= NAME_SIZE)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid key: name too long (%d chars)"), KeyString.Len()),
                EMCPErrorCode::InvalidArgument,
                TEXT("`key` exceeds the engine's FName length limit (1024). A valid FKey name is short (e.g. `W`, `SpaceBar`, `LeftMouseButton`); constructing an FName from a longer string is a fatal engine assert."));
        }

        const FKey Key(*KeyString);
        if (!Key.IsValid())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid key: %s"), *KeyString),
                EMCPErrorCode::InvalidArgument,
                TEXT("`key` did not resolve to a valid FKey. Use the canonical name (`W`, `SpaceBar`, `Escape`, `LeftShift`, `F1`, `LeftMouseButton`, `Gamepad_FaceButton_Bottom`). See the `EKeys` table in the engine source for the complete set."));
        }

        FString Injection = TEXT("slate");
        Params->TryGetStringField(TEXT("injection"), Injection);
        if (Injection != TEXT("slate") && Injection != TEXT("player_controller"))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid injection: %s. Expected: slate, player_controller"), *Injection),
                EMCPErrorCode::InvalidArgument,
                TEXT("`injection` is `slate` (default — the event enters at the Slate application, so input preprocessors, focused widgets and the game viewport all see it, like a hardware key) or `player_controller` (handed straight to APlayerController::InputKey, bypassing Slate)."));
        }

        // `focus_viewport` is tri-state for Slate injection: absent = focus the PIE
        // viewport only when keyboard focus is currently OUTSIDE the game (so the key
        // cannot land in an editor panel); true = always focus the viewport widget
        // itself; false = never touch focus.
        bool bFocusViewport = false;
        const bool bHasFocusParam = Params->TryGetBoolField(TEXT("focus_viewport"), bFocusViewport);

        const FModifierKeysState Modifiers = ParseModifiers(Params);

        FPieViewport Pie;
        const bool bPIEActive = FindPieViewport(Pie);

        TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
        Result->SetStringField(TEXT("key"), KeyString);
        Result->SetStringField(TEXT("event_type"), EventTypeStr);
        Result->SetBoolField(TEXT("pie_active"), bPIEActive);

        if (!FSlateApplication::IsInitialized())
        {
            // Headless (no Slate application): only the PlayerController path exists.
            if (bPIEActive && InjectKeyViaPlayerController(Pie, Key, bPressed))
            {
                Result->SetStringField(TEXT("injection"), TEXT("player_controller"));
                Result->SetStringField(TEXT("note"), TEXT("No Slate application in this process; the event was handed to the PlayerController."));
                return Result;
            }
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("No Slate application and no PIE PlayerController to receive the key"),
                EMCPErrorCode::NotInPie,
                TEXT("Start PIE (pie_start) so there is a player to receive input."));
        }

        FSlateApplication& App = FSlateApplication::Get();
        const uint32 UserIndex = static_cast<uint32>(App.GetUserIndexForKeyboard());

        if (!bPIEActive)
        {
            // Editor-level: inject through Slate to whatever holds editor focus.
            const bool bHandled = SendSlateKey(Key, Modifiers, UserIndex, bPressed);
            Result->SetStringField(TEXT("injection"), TEXT("slate"));
            Result->SetBoolField(TEXT("handled"), bHandled);
            Result->SetStringField(TEXT("focused_widget"), FocusedWidgetType(UserIndex));
            return Result;
        }

        // Mouse buttons are pointer events in Slate, not key events; and a PIE world
        // with no viewport widget has no Slate route at all. Both fall back to the
        // PlayerController path — reported, never silent.
        FString FallbackNote;
        if (Injection == TEXT("slate"))
        {
            if (Key.IsMouseButton())
            {
                FallbackNote = TEXT("Mouse buttons are Slate POINTER events, not key events — this was handed to the PlayerController instead. Use pie_send_mouse for a Slate-level click.");
            }
            else if (!Pie.HasSlateViewport())
            {
                FallbackNote = TEXT("The PIE world has no Slate game viewport (headless / dedicated-server PIE) — the event was handed to the PlayerController instead.");
            }
        }

        if (Injection == TEXT("player_controller") || !FallbackNote.IsEmpty())
        {
            // Legacy opt-in: focus the game viewport first so a HELD key survives the
            // engine's flush-on-focus-loss (UGameViewportClient::LostFocus →
            // APlayerController::FlushPressedKeys).
            if (bFocusViewport && Pie.Widget.IsValid())
            {
                const TSharedPtr<SWidget> FocusTarget = Pie.Widget;
                App.SetUserFocus(UserIndex, FocusTarget, EFocusCause::SetDirectly);
            }
            if (!InjectKeyViaPlayerController(Pie, Key, bPressed))
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    TEXT("The PIE world has no PlayerController to receive the key"),
                    EMCPErrorCode::NotInPie,
                    TEXT("PIE is starting up or the world has no local player yet. Poll pie_get_state until the session is running, then retry."));
            }
            Result->SetStringField(TEXT("injection"), TEXT("player_controller"));
            if (!FallbackNote.IsEmpty())
            {
                Result->SetStringField(TEXT("note"), FallbackNote);
            }
            return Result;
        }

        // Slate-level injection into the PIE session.
        const bool bFocusWasInside = IsFocusInsideViewport(Pie.Widget, UserIndex);
        bool bFocusChanged = false;
        const bool bWantFocus = bHasFocusParam ? bFocusViewport : !bFocusWasInside;
        if (bWantFocus)
        {
            const TSharedPtr<SWidget> FocusTarget = Pie.Widget;
            bFocusChanged = App.SetUserFocus(UserIndex, FocusTarget, EFocusCause::SetDirectly);
        }

        // Is this key one of the editor's own play-session shortcuts (Stop = Escape
        // by default)? Only a key DOWN triggers them. With game_only the matching
        // command is switched off for exactly this one event.
        bool bGameOnly = false;
        Params->TryGetBoolField(TEXT("game_only"), bGameOnly);
        const TSharedPtr<FUICommandInfo> PlayCommand =
            bPressed ? FindPlayWorldCommandForKey(Key, Modifiers) : TSharedPtr<FUICommandInfo>();

        bool bHandled = false;
        bool bCommandSuppressed = false;
        {
            const FScopedPlayWorldCommandSuppression Suppression(
                bGameOnly ? PlayCommand : TSharedPtr<FUICommandInfo>());
            bCommandSuppressed = Suppression.IsSuppressed();
            bHandled = SendSlateKey(Key, Modifiers, UserIndex, bPressed);
        }

        Result->SetBoolField(TEXT("game_only"), bGameOnly);
        if (PlayCommand.IsValid())
        {
            const FString CommandName = PlayCommand->GetCommandName().ToString();
            Result->SetStringField(TEXT("editor_play_command"), CommandName);
            Result->SetBoolField(TEXT("editor_play_command_suppressed"), bCommandSuppressed);
            if (!bCommandSuppressed)
            {
                Result->SetStringField(TEXT("warning"), FString::Printf(
                    TEXT("This key is the editor's '%s' play-session shortcut, which is evaluated before the game sees the key — the editor acted on it (for StopPlaySession: PIE is ending) and the game did not receive it. Pass game_only:true to deliver the key to the game instead."),
                    *CommandName));
            }
        }
        else
        {
            Result->SetField(TEXT("editor_play_command"), MakeShared<FJsonValueNull>());
            Result->SetBoolField(TEXT("editor_play_command_suppressed"), false);
        }

        Result->SetStringField(TEXT("injection"), TEXT("slate"));
        Result->SetBoolField(TEXT("handled"), bHandled);
        Result->SetBoolField(TEXT("focus_changed"), bFocusChanged);
        Result->SetBoolField(TEXT("focus_was_in_game"), bFocusWasInside);
        Result->SetStringField(TEXT("focused_widget"), FocusedWidgetType(UserIndex));
        DescribeModifiers(Modifiers, Result);
        return Result;
    }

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
        if (!bMove && !bDown && !bUp && !bClick)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Invalid event_type: %s. Expected: move, pressed, released, click"), *EventTypeStr),
                EMCPErrorCode::InvalidArgument,
                TEXT("`event_type` must be exactly `move`, `pressed`, `released`, or `click` (move + press + release at the point, delivered in one editor tick — the reliable way to actuate a UI button)."));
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

        const FModifierKeysState Modifiers = ParseModifiers(Params);

        FPieViewport Pie;
        const bool bPIEActive = FindPieViewport(Pie);

        // Mouse events are hit-tested against the on-screen geometry of Slate windows, and a
        // minimized window is skipped by that hit test — a click aimed at a minimized PIE
        // viewport would land on whatever editor window is under the point. This is the
        // one input path that needs the PIE window visible (not focused, not in front:
        // Slate hit-tests its own windows, not the OS z-order). Say so; never restore or
        // activate the window to make it work.
        if (bPIEActive && Space != TEXT("screen") && MCPUnattended::IsPieWindowMinimized())
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                TEXT("pie_send_mouse needs a visible PIE window: it is minimized, and mouse events are hit-tested against on-screen window geometry. Nothing was sent."),
                EMCPErrorCode::EngineBusy,
                TEXT("Restore the PIE window (it need not be focused or in front, and may be on another virtual desktop), or drive the game without the mouse: pie_send_keystrokes and pie_inject_input_action work with the window minimized."));
            Err->SetBoolField(TEXT("requires_visible_window"), true);
            Err->SetBoolField(TEXT("window_minimized"), true);
            return Err;
        }

        FPieViewport Pie;
        const bool bPIEActive = FindPieViewport(Pie);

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
        {
            const FWidgetPath Path = App.LocateWindowUnderMouse(ScreenPos, App.GetInteractiveTopLevelWindows(), false, static_cast<int32>(UserIndex));
            if (Path.IsValid())
            {
                WidgetUnderPoint = Path.GetLastWidget()->GetTypeAsString();
                bOverPieViewport = Pie.Widget.IsValid() && Path.ContainsWidget(Pie.Widget.Get());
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

        if (bMove)
        {
            bHandled = SendMove();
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
        Result->SetStringField(TEXT("button"), ButtonStr);
        DescribeModifiers(Modifiers, Result);
        Result->SetBoolField(TEXT("handled"), bHandled);
        Result->SetBoolField(TEXT("pie_active"), bPIEActive);
        Result->SetStringField(TEXT("widget_under_point"), WidgetUnderPoint);
        Result->SetBoolField(TEXT("over_pie_viewport"), bOverPieViewport);
        Result->SetBoolField(TEXT("app_active"), App.IsActive());
        if (bUp || bClick)
        {
            Result->SetBoolField(TEXT("release_forced_to_viewport"), bReleaseForced);
        }
        if (Pie.SceneViewport && !bMove)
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
