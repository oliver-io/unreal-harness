#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

/**
 * Tooltips of UMG widgets in a running PIE session — read them, show one, capture it, hide it
 * (`pie_tooltip_read`, `pie_tooltip_show`, `pie_tooltip_capture`, `pie_tooltip_hide`).
 *
 * Why the harness needs its own path. Slate decides every frame which tooltip to show
 * (FSlateUser::UpdateTooltip, Slate/Private/Framework/Application/SlateUser.cpp:1218-1518):
 * it hit-tests the REAL OS cursor position (FSlateUser::GetCursorPosition reads the platform
 * cursor, SlateUser.cpp:433-446) and only while the editor is the active application or that
 * cursor is directly over a Slate window (SlateUser.cpp:1235-1245). pie_send_mouse moves no
 * real cursor, so a synthetic hover never raises a tooltip, and an unattended editor (not
 * foreground, cursor elsewhere) never shows one at all.
 *
 *   read    — the widget's tooltip as UMG holds it (ToolTipText, ToolTipWidget, the bound
 *             delegates) and as Slate holds it (the IToolTip Slate would show, its text, empty
 *             or not), the tooltip Slate would pick for a cursor resting on the widget's centre
 *             (the same leaf-to-root walk UpdateTooltip does), visibility / enabled / geometry
 *             and a small subtree. Read-only.
 *   show    — puts the widget's OWN IToolTip up through the engine's spawn path
 *             (FSlateApplication::SpawnToolTip → FSlateUser::ShowTooltip, SlateUser.cpp:557-581)
 *             at the point a resting cursor would put it (widget centre + the engine's
 *             12 x 8 px offset, SlateUser.cpp:22), and keeps it up for duration_ms. See
 *             MCPPieTooltip_Hold.cpp for how it is held and what that costs.
 *   capture — PNG of the PIE game viewport with the shown tooltip window composited at its
 *             on-screen position (both read back from Slate's renderer), plus the tooltip
 *             window alone. The existing screenshot tools cannot include it: a tooltip is its
 *             own top-level window.
 *   hide    — closes a tooltip shown by `show` (also closed on expiry, on the next show, and
 *             when PIE ends).
 *
 * Plugin protocol 12. Implementation split across 4 .cpp files — see MCPPieTooltip.cpp for the
 * map (lookup + describe helpers; _Read: read; _Hold: show / hide / the hold; _Capture: capture);
 * shared declarations in MCPPieTooltip_Internal.h.
 */
namespace MCPPieTooltip
{
    /** Wire command `pie_tooltip_read`. */
    TSharedPtr<FJsonObject> HandleRead(const TSharedPtr<FJsonObject>& Params);

    /** Wire command `pie_tooltip_show`. */
    TSharedPtr<FJsonObject> HandleShow(const TSharedPtr<FJsonObject>& Params);

    /** Wire command `pie_tooltip_capture`. */
    TSharedPtr<FJsonObject> HandleCapture(const TSharedPtr<FJsonObject>& Params);

    /** Wire command `pie_tooltip_hide`. */
    TSharedPtr<FJsonObject> HandleHide(const TSharedPtr<FJsonObject>& Params);
}
