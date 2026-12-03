// pie_tooltip_read — a widget's tooltip as UMG and Slate hold it, the tooltip a cursor resting
// on the widget would get, visibility / enabled / geometry and a small subtree. Read-only.
// Satellite of MCPPieTooltip.cpp (file map there); design in MCPPieTooltip.h.
//
// Engine references (UE 5.7), read before writing this file:
//   - Runtime/Slate/Private/Framework/Application/SlateUser.cpp:1247-1291 (UpdateTooltip): the
//     path under the cursor is LocateWindowUnderMouse(cursor, GetInteractiveTopLevelWindows(),
//     bIgnoreEnabledStatus = true, user); it is walked from the leaf towards the window and the
//     first widget whose GetToolTip() is valid and !IsEmpty() provides the tooltip; a path whose
//     window is the tooltip window itself is ignored (:1251). DescribeHover replays exactly that
//     walk at the widget's centre — a point, not the real cursor, so it answers "what would a
//     hover here show" without needing a cursor, the foreground or a tooltip window.
//   - Runtime/UMG/Private/Components/Widget.cpp:56-139: FDelegateToolTip::AsWidget executes the
//     game's ToolTipWidgetDelegate — never called here (the delegate's widget is not built).

#include "MCPPieTooltip.h"
#include "MCPPieTooltip_Internal.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPPythonLibrary.h"

#include "Blueprint/UserWidget.h"
#include "Blueprint/WidgetTree.h"
#include "Components/PanelWidget.h"
#include "Components/TextBlock.h"
#include "Components/Widget.h"
#include "Framework/Application/SlateApplication.h"
#include "Layout/WidgetPath.h"
#include "UObject/UObjectIterator.h"
#include "Widgets/IToolTip.h"
#include "Widgets/SWindow.h"

namespace MCPPieTooltip::Internal
{
    /** The UMG widget in a PIE world whose cached Slate widget is Slate, or null. */
    static UWidget* FindPieWidgetForSlate(const SWidget* Slate)
    {
        if (!Slate)
        {
            return nullptr;
        }
        for (TObjectIterator<UWidget> It; It; ++It)
        {
            UWidget* Candidate = *It;
            if (IsPieWorldWidget(Candidate) && Candidate->GetCachedWidget().Get() == Slate)
            {
                return Candidate;
            }
        }
        return nullptr;
    }

    /** The tooltip Slate would pick for a cursor resting on the widget's centre. */
    static TSharedPtr<FJsonObject> DescribeHover(UWidget* Widget)
    {
        TSharedPtr<FJsonObject> Hover = MakeShared<FJsonObject>();
        const FMCPWidgetGeometry Geo = UMCPPythonLibrary::GetWidgetGeometry(Widget);
        if (!FSlateApplication::IsInitialized())
        {
            Hover->SetBoolField(TEXT("available"), false);
            Hover->SetStringField(TEXT("note"), TEXT("no Slate application in this process"));
            return Hover;
        }
        if (!Geo.bLaidOut)
        {
            Hover->SetBoolField(TEXT("available"), false);
            Hover->SetStringField(TEXT("note"), Geo.Note);
            return Hover;
        }
        FSlateApplication& App = FSlateApplication::Get();
        const FVector2D Center = Geo.ScreenPosition + Geo.ScreenSize * 0.5;
        Hover->SetObjectField(TEXT("point_screen"), PointJson(Center.X, Center.Y));
        if (Geo.bHasPieViewport)
        {
            Hover->SetObjectField(TEXT("point_viewport"), PointJson(Geo.ViewportCenter.X, Geo.ViewportCenter.Y));
        }

        FWidgetPath Path = App.LocateWindowUnderMouse(Center, App.GetInteractiveTopLevelWindows(), /*bIgnoreEnabledStatus=*/true, App.GetUserIndexForMouse());
        if (!Path.IsValid())
        {
            Hover->SetBoolField(TEXT("available"), false);
            Hover->SetStringField(TEXT("note"), TEXT("no window is under the widget's centre (its window is minimized or off screen)"));
            return Hover;
        }
        Hover->SetBoolField(TEXT("available"), true);
        Hover->SetStringField(TEXT("widget_under_point"), Path.GetLastWidget()->GetTypeAsString());
        if (Path.GetWindow()->GetType() == EWindowType::ToolTip)
        {
            // UpdateTooltip ignores a path in the tooltip window itself (SlateUser.cpp:1251).
            Hover->SetStringField(TEXT("tooltip_source"), TEXT("none"));
            Hover->SetStringField(TEXT("note"), TEXT("a tooltip window covers the widget's centre; Slate would not pick a new tooltip here"));
            return Hover;
        }

        const TSharedPtr<SWidget> Target = Widget->GetCachedWidget();
        int32 TargetIndex = INDEX_NONE;
        for (int32 i = 0; i < Path.Widgets.Num(); ++i)
        {
            if (&Path.Widgets[i].Widget.Get() == Target.Get())
            {
                TargetIndex = i;
            }
        }
        Hover->SetBoolField(TEXT("widget_in_path"), TargetIndex != INDEX_NONE);

        int32 ProviderIndex = INDEX_NONE;
        TSharedPtr<IToolTip> Provided;
        for (int32 i = Path.Widgets.Num() - 1; i >= 0; --i)
        {
            const TSharedPtr<IToolTip> Candidate = Path.Widgets[i].Widget->GetToolTip();
            if (Candidate.IsValid() && !Candidate->IsEmpty())
            {
                ProviderIndex = i;
                Provided = Candidate;
                break;
            }
        }

        FString Source = TEXT("none");
        if (ProviderIndex != INDEX_NONE)
        {
            if (TargetIndex == INDEX_NONE)
            {
                Source = TEXT("other");
            }
            else if (ProviderIndex == TargetIndex)
            {
                Source = TEXT("self");
            }
            else
            {
                Source = ProviderIndex > TargetIndex ? TEXT("descendant") : TEXT("ancestor");
            }
            const SWidget* ProviderSlate = &Path.Widgets[ProviderIndex].Widget.Get();
            Hover->SetStringField(TEXT("provider_slate_type"), ProviderSlate->GetTypeAsString());
            UWidget* ProviderUmg = ProviderSlate == Target.Get() ? Widget : FindPieWidgetForSlate(ProviderSlate);
            if (ProviderUmg)
            {
                Hover->SetStringField(TEXT("provider_widget"), ProviderUmg->GetName());
                Hover->SetStringField(TEXT("provider_path"), WidgetPath(ProviderUmg));
            }
            // A delegate tooltip (UMG ToolTipWidgetDelegate) would be built by AsWidget — skip its text.
            const bool bDelegate = ProviderUmg && ProviderUmg->ToolTipWidgetDelegate.IsBound();
            Hover->SetStringField(TEXT("text"), bDelegate ? FString() : ToolTipTextOf(Provided));
            Hover->SetBoolField(TEXT("same_tooltip_as_widget"), Provided == GetSlateToolTip(Widget));
        }
        Hover->SetStringField(TEXT("tooltip_source"), Source);
        return Hover;
    }

    /** Children of a widget: a panel's slots, or a UserWidget's tree root. */
    static void TooltipChildrenOf(UWidget* Widget, TArray<UWidget*>& Out)
    {
        if (const UPanelWidget* Panel = Cast<UPanelWidget>(Widget))
        {
            for (int32 i = 0; i < Panel->GetChildrenCount(); ++i)
            {
                if (UWidget* Child = Panel->GetChildAt(i))
                {
                    Out.Add(Child);
                }
            }
        }
        else if (const UUserWidget* User = Cast<UUserWidget>(Widget))
        {
            if (User->WidgetTree && User->WidgetTree->RootWidget)
            {
                Out.Add(User->WidgetTree->RootWidget);
            }
        }
    }

    static void DescribeSubtree(UWidget* Widget, int32 Depth, int32 MaxDepth, int32 MaxNodes,
        TArray<TSharedPtr<FJsonValue>>& Out, bool& bOutTruncated)
    {
        if (!Widget)
        {
            return;
        }
        if (Out.Num() >= MaxNodes)
        {
            bOutTruncated = true;
            return;
        }
        const FMCPWidgetGeometry Geo = UMCPPythonLibrary::GetWidgetGeometry(Widget);
        TSharedPtr<FJsonObject> Node = MakeShared<FJsonObject>();
        Node->SetNumberField(TEXT("depth"), Depth);
        Node->SetStringField(TEXT("name"), Widget->GetName());
        Node->SetStringField(TEXT("class"), Widget->GetClass()->GetName());
        Node->SetStringField(TEXT("visibility"), TooltipVisibilityName(Widget->GetVisibility()));
        Node->SetBoolField(TEXT("laid_out"), Geo.bLaidOut);
        Node->SetObjectField(TEXT("local_size"), TooltipSizeJson(Geo.LocalSize));
        Node->SetObjectField(TEXT("desired_size"), TooltipSizeJson(Geo.DesiredSize));
        if (Geo.bHasPieViewport && Geo.bLaidOut)
        {
            Node->SetObjectField(TEXT("viewport"), RectJson(Geo.ViewportPosition.X, Geo.ViewportPosition.Y, Geo.ViewportSize.X, Geo.ViewportSize.Y));
        }
        if (const UTextBlock* Text = Cast<UTextBlock>(Widget))
        {
            Node->SetStringField(TEXT("text"), Text->GetText().ToString());
        }
        const FString NodeTip = Widget->GetToolTipText().ToString();
        if (!NodeTip.IsEmpty())
        {
            Node->SetStringField(TEXT("tooltip_text"), NodeTip);
        }
        Out.Add(MakeShared<FJsonValueObject>(Node));

        if (Depth >= MaxDepth)
        {
            TArray<UWidget*> Pending;
            TooltipChildrenOf(Widget, Pending);
            if (Pending.Num() > 0)
            {
                Node->SetNumberField(TEXT("children_not_listed"), Pending.Num());
            }
            return;
        }
        TArray<UWidget*> Children;
        TooltipChildrenOf(Widget, Children);
        for (UWidget* Child : Children)
        {
            DescribeSubtree(Child, Depth + 1, MaxDepth, MaxNodes, Out, bOutTruncated);
        }
    }
}

namespace MCPPieTooltip
{
    TSharedPtr<FJsonObject> HandleRead(const TSharedPtr<FJsonObject>& Params)
    {
        using namespace MCPPieTooltip::Internal;

        if (!Params.IsValid())
        {
            return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing params"), EMCPErrorCode::InvalidArgument,
                TEXT("Pass widget_name or widget_path."));
        }
        FResolvedWidget Resolved;
        if (TSharedPtr<FJsonObject> Err = ResolveWidget(Params, Resolved))
        {
            return Err;
        }
        UWidget* Widget = Resolved.Widget;

        double MaxDepthNumber = 2.0, MaxNodesNumber = 40.0;
        Params->TryGetNumberField(TEXT("subtree_depth"), MaxDepthNumber);
        Params->TryGetNumberField(TEXT("subtree_max_nodes"), MaxNodesNumber);
        const int32 MaxDepth = FMath::Clamp(static_cast<int32>(MaxDepthNumber), 0, 8);
        const int32 MaxNodes = FMath::Clamp(static_cast<int32>(MaxNodesNumber), 1, 200);

        TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
        TSharedPtr<FJsonObject> Info = MakeShared<FJsonObject>();
        Info->SetStringField(TEXT("name"), Widget->GetName());
        Info->SetStringField(TEXT("class"), Widget->GetClass()->GetName());
        Info->SetStringField(TEXT("path"), Resolved.Path);
        Info->SetStringField(TEXT("visibility"), TooltipVisibilityName(Widget->GetVisibility()));
        Info->SetBoolField(TEXT("is_visible"), Widget->IsVisible());
        Info->SetBoolField(TEXT("chain_visible"), TooltipChainVisible(Widget));
        Info->SetBoolField(TEXT("enabled"), Widget->GetIsEnabled());
        Info->SetObjectField(TEXT("geometry"), DescribeGeometry(Widget));
        if (const UTextBlock* Text = Cast<UTextBlock>(Widget))
        {
            Info->SetStringField(TEXT("text"), Text->GetText().ToString());
        }
        Result->SetObjectField(TEXT("widget"), Info);
        Result->SetNumberField(TEXT("match_count"), Resolved.MatchCount);
        Result->SetObjectField(TEXT("tooltip"), DescribeToolTip(Widget));
        Result->SetObjectField(TEXT("hover"), DescribeHover(Widget));

        TArray<TSharedPtr<FJsonValue>> Subtree;
        bool bTruncated = false;
        DescribeSubtree(Widget, 0, MaxDepth, MaxNodes, Subtree, bTruncated);
        Result->SetArrayField(TEXT("subtree"), Subtree);
        Result->SetBoolField(TEXT("subtree_truncated"), bTruncated);

        Result->SetObjectField(TEXT("held_tooltip"), DescribeHold());
        if (FSlateApplication::IsInitialized())
        {
            Result->SetBoolField(TEXT("tooltips_allowed"), FSlateApplication::Get().GetAllowTooltips());
        }
        return Result;
    }
}
