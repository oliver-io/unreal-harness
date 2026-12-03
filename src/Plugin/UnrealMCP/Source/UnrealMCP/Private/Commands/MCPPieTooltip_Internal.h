#pragma once

// Internal to the pie_tooltip_* commands — shared by
//   MCPPieTooltip.cpp          (widget lookup, describe helpers)
//   MCPPieTooltip_Read.cpp     (pie_tooltip_read)
//   MCPPieTooltip_Hold.cpp     (pie_tooltip_show / pie_tooltip_hide, the held tooltip)
//   MCPPieTooltip_Capture.cpp  (pie_tooltip_capture)
// Design notes and engine references: MCPPieTooltip.h and the top of each .cpp.

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

class IToolTip;
class SWidget;
class SWindow;
class UWidget;
enum class ESlateVisibility : uint8;

namespace MCPPieTooltip::Internal
{
    /** One UMG widget picked by widget_name / widget_path (+ index). */
    struct FResolvedWidget
    {
        UWidget* Widget = nullptr;
        /** Names from the outermost widget down to this one, joined by '/'. */
        FString Path;
        /** How many widgets matched before `index` picked one. */
        int32 MatchCount = 0;
    };

    /**
     * Resolve `widget_name` | `widget_path` (+ `index`, `include_unconstructed`) to one UMG
     * widget living in a PIE world. Returns null and fills Out on success; otherwise the error
     * response (not_in_pie, node_not_found, ambiguous_target with candidates[], out_of_range,
     * invalid_argument).
     */
    TSharedPtr<FJsonObject> ResolveWidget(const TSharedPtr<FJsonObject>& Params, FResolvedWidget& Out);

    /** Names from the outermost widget (crossing UserWidget boundaries) down to Widget, '/'-joined. */
    FString WidgetPath(const UWidget* Widget);

    /** A live (not CDO / archetype / being destroyed) widget whose world is a PIE world. */
    bool IsPieWorldWidget(UWidget* Widget);

    /** Every widget from Widget up to its outermost parent reports IsVisible(). */
    bool TooltipChainVisible(const UWidget* Widget);

    /** "Visible", "Collapsed", "Hidden", "HitTestInvisible", "SelfHitTestInvisible". */
    FString TooltipVisibilityName(ESlateVisibility Visibility);

    /** {w, h} */
    TSharedPtr<FJsonObject> TooltipSizeJson(const FVector2D& Size);

    /** mcp_widget_rect's fields (UMCPPythonLibrary::GetWidgetGeometry) as JSON. */
    TSharedPtr<FJsonObject> DescribeGeometry(UWidget* Widget);

    /** UMG + Slate view of the widget's tooltip (see pie_tooltip_read). Never builds a delegate tooltip. */
    TSharedPtr<FJsonObject> DescribeToolTip(UWidget* Widget);

    /** The IToolTip on the widget's Slate widget (what a hover would show), or null. */
    TSharedPtr<IToolTip> GetSlateToolTip(UWidget* Widget);

    /** Text of an IToolTip when it is an SToolTip (text tooltip), else empty. Never calls AsWidget on other types. */
    FString ToolTipTextOf(const TSharedPtr<IToolTip>& ToolTip);

    /**
     * Desktop pixels → PIE game-viewport pixels (the space pie_send_mouse takes by default), the
     * same mapping UMCPPythonLibrary::GetWidgetGeometry uses. False without a laid-out PIE viewport.
     */
    bool ScreenToPieViewport(const FVector2D& Screen, FVector2D& OutViewport, FVector2D& OutPixelsPerDesktop);

    /** {x, y, w, h} */
    TSharedPtr<FJsonObject> RectJson(double X, double Y, double W, double H);

    /** {x, y} */
    TSharedPtr<FJsonObject> PointJson(double X, double Y);

    /** The state of the tooltip pie_tooltip_show is holding (MCPPieTooltip_Hold.cpp). */
    TSharedPtr<FJsonObject> DescribeHold();

    /**
     * The window currently showing the held tooltip, or null. bOutSettled is true once the
     * engine's fade-in / slide (TooltipSummonDelay 0.15 s + TooltipIntroDuration 0.1 s,
     * SlateUser.cpp:47-56, 1474-1490) has finished, i.e. the window is at its final spot.
     * OutHeldText / OutWidgetPath describe what is held. (MCPPieTooltip_Hold.cpp)
     */
    TSharedPtr<SWindow> GetHeldToolTipWindow(bool& bOutSettled, double& OutMsUntilSettled, FString& OutHeldText, FString& OutWidgetPath);

    /** Seconds after a show until the tooltip window has stopped moving (fade-in + slide). */
    constexpr double SettleSeconds = 0.3;
}
