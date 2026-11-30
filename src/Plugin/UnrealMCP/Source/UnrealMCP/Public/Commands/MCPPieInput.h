#pragma once

#include "CoreMinimal.h"
#include "Json.h"

/**
 * Synthetic keyboard / mouse input (`pie_send_keystrokes`, `pie_send_mouse`).
 *
 * Two injection levels exist, and which one an event enters at decides who
 * gets to see it:
 *
 *   "slate"             — the event enters where the operating system's own
 *                         events enter: FSlateApplication::ProcessKeyDownEvent /
 *                         ProcessMouseButtonDownEvent. Slate input
 *                         preprocessors (IInputProcessor) see it first, then the
 *                         focused / hit-tested widget (in-game UMG included),
 *                         then — through the game viewport widget — the
 *                         PlayerController and Enhanced Input. This is the path
 *                         a real key press takes.
 *
 *   "player_controller" — the event is handed straight to
 *                         APlayerController::InputKey. It skips Slate entirely:
 *                         no preprocessor, no widget and no viewport sees it.
 *                         Needs no focus and never moves it.
 *
 * Handlers live in MCPPieInput.cpp / MCPPieInput_Mouse.cpp (not in
 * MCPAutomationCommands.cpp) to keep that file from
 * growing further; FMCPAutomationCommands::HandleCommand routes to them.
 */
namespace MCPPieInput
{
    /** One keyboard event. Wire command `pie_send_keystrokes` (one event per command). */
    TSharedPtr<FJsonObject> HandleSendKey(const TSharedPtr<FJsonObject>& Params);

    /** One mouse event (move / pressed / released / click / wheel). Wire command `pie_send_mouse`.
     *  Implemented in MCPPieInput_Mouse.cpp. */
    TSharedPtr<FJsonObject> HandleSendMouse(const TSharedPtr<FJsonObject>& Params);
}
