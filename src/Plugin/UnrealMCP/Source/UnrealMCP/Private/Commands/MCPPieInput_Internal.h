#pragma once

// Internal to the synthetic-input implementation — shared by
//   MCPPieInput.cpp        (these helpers' definitions, pie_send_keystrokes)
//   MCPPieInput_Mouse.cpp  (pie_send_mouse: move / pressed / released / click / wheel)
// The engine facts both rely on are at the top of MCPPieInput.cpp.

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "GenericPlatform/GenericApplication.h" // FModifierKeysState
#include "Widgets/SViewport.h"

class UWorld;
class UGameViewportClient;
class FSceneViewport;
class SWindow;

namespace MCPPieInput::Internal
{
    struct FPieViewport
    {
        UWorld* World = nullptr;
        UGameViewportClient* Client = nullptr;
        FSceneViewport* SceneViewport = nullptr;
        TSharedPtr<SViewport> Widget;
        /** FWorldContext::PIEInstance of World (pie_get_state worlds[].pie_instance); INDEX_NONE until resolved. */
        int32 PieInstance = INDEX_NONE;

        bool HasSlateViewport() const { return SceneViewport != nullptr && Widget.IsValid(); }
    };

    /** The first PIE world that owns a game viewport (a dedicated-server PIE world has none). */
    bool FindPieViewport(FPieViewport& Out);

    /**
     * The optional `pie_instance` parameter (plugin protocol 17). Absent: returns null with
     * bOutGiven = false and Out untouched — the caller keeps FindPieViewport (the behaviour before
     * protocol 17). Present: returns null with Out filled from the PIE world context whose
     * FWorldContext::PIEInstance equals it (its world, game viewport client, scene viewport and
     * viewport widget), or the error response to return as-is: not a non-negative integer
     * (invalid_argument), PIE not running (not_in_pie), no PIE world with that index (out_of_range,
     * with `pie_instances`), or that world has no game viewport — e.g. the dedicated server of
     * net_mode "client" (invalid_argument, with `pie_instances`).
     */
    TSharedPtr<FJsonObject> ResolveRequestedPieInstance(const TSharedPtr<FJsonObject>& Params, FPieViewport& Out, bool& bOutGiven);

    /** {title, screen_x, screen_y, width, height} of a window in desktop pixels; null for no window. */
    TSharedPtr<FJsonObject> DescribeWindow(const TSharedPtr<SWindow>& Window);

    /** `modifiers` {shift, ctrl, alt, cmd} → the state carried on a key / pointer event. */
    FModifierKeysState ParseModifiers(const TSharedPtr<FJsonObject>& Params);

    /** Adds `modifiers` {shift, ctrl, alt, cmd} to a result. */
    void DescribeModifiers(const FModifierKeysState& Modifiers, const TSharedPtr<FJsonObject>& Result);
}
