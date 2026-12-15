// Synthetic keyboard / mouse input. Implementation split across 2 .cpp files:
//   - MCPPieInput.cpp       (this file): shared helpers (MCPPieInput_Internal.h) +
//                           pie_send_keystrokes.
//   - MCPPieInput_Mouse.cpp: pie_send_mouse (move / pressed / released / click / wheel).

#include "Commands/MCPPieInput.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPPieInput_Internal.h"

#include "Dom/JsonValue.h"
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
//   - `pie_instance` (protocol 17): Runtime/Engine/Classes/Engine/Engine.h:400 FWorldContext::PIEInstance
//       (the index pie_get_state reports as worlds[].pie_instance), :390 GameViewport;
//       Engine/GameViewportClient.h:153 GetGameViewport(), :157 GetGameViewportWidget();
//       SlateCore/Widgets/SWindow.h:447 GetTitle(), :498 GetPositionInScreen(), :501 GetSizeInScreen().

namespace MCPPieInput::Internal
{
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
                Out.PieInstance = Context.PIEInstance;
                bFoundWorld = true;
            }
            if (UGameViewportClient* Client = Context.GameViewport)
            {
                Out.World = Context.World();
                Out.PieInstance = Context.PIEInstance;
                Out.Client = Client;
                Out.SceneViewport = Client->GetGameViewport();
                Out.Widget = Client->GetGameViewportWidget();
                return true;
            }
        }
        return bFoundWorld;
    }

    TSharedPtr<FJsonObject> ResolveRequestedPieInstance(const TSharedPtr<FJsonObject>& Params, FPieViewport& Out, bool& bOutGiven)
    {
        bOutGiven = Params.IsValid() && Params->HasField(TEXT("pie_instance"));
        if (!bOutGiven)
        {
            return nullptr;
        }
        double Requested = -1.0;
        if (!Params->TryGetNumberField(TEXT("pie_instance"), Requested) || !FMath::IsFinite(Requested)
            || Requested < 0.0 || Requested > static_cast<double>(MAX_int32) || Requested != FMath::FloorToDouble(Requested))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Invalid pie_instance: expected a non-negative integer"),
                EMCPErrorCode::InvalidArgument,
                TEXT("`pie_instance` is the PIE instance index pie_get_state reports as worlds[].pie_instance. Omit it to target the first PIE world with a viewport."));
        }
        const int32 Instance = static_cast<int32>(Requested);
        if (!GEditor || !GEditor->IsPlaySessionInProgress() || !GEngine)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("pie_instance %d was given but PIE is not running"), Instance),
                EMCPErrorCode::NotInPie,
                TEXT("Start PIE (pie_start) and read the instance indices from pie_get_state worlds[]."));
        }

        TArray<TSharedPtr<FJsonValue>> Known;
        const FWorldContext* Match = nullptr;
        for (const FWorldContext& Context : GEngine->GetWorldContexts())
        {
            if (Context.WorldType != EWorldType::PIE || !Context.World())
            {
                continue;
            }
            Known.Add(MakeShared<FJsonValueNumber>(Context.PIEInstance));
            if (!Match && Context.PIEInstance == Instance)
            {
                Match = &Context;
            }
        }
        if (!Match)
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("No PIE world has pie_instance %d. Nothing was sent."), Instance),
                EMCPErrorCode::OutOfRange,
                TEXT("Pass one of `pie_instances` (pie_get_state worlds[].pie_instance)."));
            Err->SetArrayField(TEXT("pie_instances"), Known);
            return Err;
        }

        UGameViewportClient* Client = Match->GameViewport;
        FSceneViewport* SceneViewport = Client ? Client->GetGameViewport() : nullptr;
        const TSharedPtr<SViewport> Widget = Client ? Client->GetGameViewportWidget() : TSharedPtr<SViewport>();
        if (!Client || !SceneViewport || !Widget.IsValid())
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("PIE instance %d has no game viewport (a dedicated-server PIE world has none). Nothing was sent."), Instance),
                EMCPErrorCode::InvalidArgument,
                TEXT("Pick an instance whose pie_get_state worlds[] entry has has_viewport:true."));
            Err->SetArrayField(TEXT("pie_instances"), Known);
            return Err;
        }

        Out.World = Match->World();
        Out.Client = Client;
        Out.SceneViewport = SceneViewport;
        Out.Widget = Widget;
        Out.PieInstance = Instance;
        return nullptr;
    }

    TSharedPtr<FJsonObject> DescribeWindow(const TSharedPtr<SWindow>& Window)
    {
        if (!Window.IsValid())
        {
            return nullptr;
        }
        const FVector2D Pos = FVector2D(Window->GetPositionInScreen());
        const FVector2D Size = FVector2D(Window->GetSizeInScreen());
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
        Obj->SetStringField(TEXT("title"), Window->GetTitle().ToString());
        Obj->SetNumberField(TEXT("screen_x"), Pos.X);
        Obj->SetNumberField(TEXT("screen_y"), Pos.Y);
        Obj->SetNumberField(TEXT("width"), Size.X);
        Obj->SetNumberField(TEXT("height"), Size.Y);
        return Obj;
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
}

namespace
{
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

    bool InjectKeyViaPlayerController(const MCPPieInput::Internal::FPieViewport& Pie, const FKey& Key, bool bPressed)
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

        TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
        Result->SetStringField(TEXT("key"), KeyString);
        Result->SetStringField(TEXT("event_type"), EventTypeStr);
        Result->SetBoolField(TEXT("pie_active"), bPIEActive);
        if (bPIEActive)
        {
            Result->SetNumberField(TEXT("pie_instance"), Pie.PieInstance);
            Result->SetBoolField(TEXT("pie_instance_requested"), bInstanceGiven);
        }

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
        const TSharedPtr<SWindow> PieWindow = App.FindWidgetWindow(Pie.Widget.ToSharedRef());

        // A named instance: a Slate key goes to whatever holds keyboard focus, so the key reaches
        // that instance only if focus is inside its viewport now. Never send it anywhere else.
        if (bInstanceGiven && !IsFocusInsideViewport(Pie.Widget, UserIndex))
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Keyboard focus is outside PIE instance %d's viewport (on '%s'), so the key would go elsewhere. Nothing was sent."),
                    Pie.PieInstance, *FocusedWidgetType(UserIndex)),
                EMCPErrorCode::EngineBusy,
                TEXT("Omit focus_viewport (the viewport is focused when focus is outside it) or pass focus_viewport:true; or use injection:\"player_controller\"."));
            Err->SetNumberField(TEXT("pie_instance"), Pie.PieInstance);
            Err->SetBoolField(TEXT("focus_changed"), bFocusChanged);
            Err->SetStringField(TEXT("focused_widget"), FocusedWidgetType(UserIndex));
            if (const TSharedPtr<FJsonObject> WindowObj = Internal::DescribeWindow(PieWindow))
            {
                Err->SetObjectField(TEXT("pie_window"), WindowObj);
            }
            return Err;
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
        if (const TSharedPtr<FJsonObject> WindowObj = Internal::DescribeWindow(PieWindow))
        {
            Result->SetObjectField(TEXT("pie_window"), WindowObj);
        }
        Result->SetBoolField(TEXT("focus_changed"), bFocusChanged);
        Result->SetBoolField(TEXT("focus_was_in_game"), bFocusWasInside);
        Result->SetStringField(TEXT("focused_widget"), FocusedWidgetType(UserIndex));
        Internal::DescribeModifiers(Modifiers, Result);
        return Result;
    }
}
