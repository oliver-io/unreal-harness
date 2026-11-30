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

namespace MCPPieInput::Internal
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
    bool FindPieViewport(FPieViewport& Out);

    /** `modifiers` {shift, ctrl, alt, cmd} → the state carried on a key / pointer event. */
    FModifierKeysState ParseModifiers(const TSharedPtr<FJsonObject>& Params);

    /** Adds `modifiers` {shift, ctrl, alt, cmd} to a result. */
    void DescribeModifiers(const FModifierKeysState& Modifiers, const TSharedPtr<FJsonObject>& Result);
}
