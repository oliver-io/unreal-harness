// The widget lookup and describe helpers shared by the pie_tooltip_* commands.
// Implementation split across 4 .cpp files:
//   MCPPieTooltip.cpp          — this file: widget lookup (widget_name / widget_path / index),
//                                tooltip + geometry description helpers
//   MCPPieTooltip_Read.cpp     — pie_tooltip_read (hover resolution, subtree)
//   MCPPieTooltip_Hold.cpp     — pie_tooltip_show / pie_tooltip_hide and the held tooltip
//   MCPPieTooltip_Capture.cpp  — pie_tooltip_capture (viewport + tooltip window PNG)
// Design: MCPPieTooltip.h. Shared declarations: MCPPieTooltip_Internal.h.
//
// Engine references (UE 5.7), read before writing this file:
//   - Runtime/UMG/Private/Components/Widget.cpp:1520-1540 (SynchronizeProperties): the UMG
//     tooltip lands on GetCachedWidget() as, in this order, an FDelegateToolTip when
//     ToolTipWidgetDelegate is bound (its AsWidget() EXECUTES the delegate and builds the
//     widget, Widget.cpp:56-139 — so this file never calls AsWidget on such a tooltip), an
//     SToolTip wrapping ToolTipWidget->TakeWidget() (TextMargin 0, no border), or
//     SWidget::SetToolTipText(binding of ToolTipText) — an SToolTip with that text.
//     UWidget::SetToolTipText / SetToolTip (Widget.cpp:526-564) update the live Slate widget.
//   - Runtime/UMG/Public/Components/Widget.h:270-286: ToolTipTextDelegate, ToolTipText (Getter
//     GetToolTipText), ToolTipWidget (Getter GetToolTip), ToolTipWidgetDelegate — public.
//   - Runtime/Slate/Public/Widgets/SToolTip.h: IsEmpty() = no content widget and empty text;
//     GetTextTooltip() returns the text attribute's current value; AsWidget() = itself.
//   - Runtime/SlateCore/Public/Widgets/SWidget.h:960 `virtual TSharedPtr<IToolTip> GetToolTip()`.
//   - The hover replay (which tooltip a resting cursor would get) is in MCPPieTooltip_Read.cpp.

#include "MCPPieTooltip.h"
#include "MCPPieTooltip_Internal.h"
#include "MCPPieInput_Internal.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPPythonLibrary.h"

#include "Algo/Reverse.h"
#include "Blueprint/UserWidget.h"
#include "Blueprint/WidgetTree.h"
#include "Components/PanelWidget.h"
#include "Components/TextBlock.h"
#include "Components/Widget.h"
#include "Engine/World.h"
#include "Framework/Application/SlateApplication.h"
#include "Layout/Geometry.h"
#include "Layout/WidgetPath.h"
#include "Slate/SceneViewport.h"
#include "UObject/UObjectIterator.h"
#include "Widgets/IToolTip.h"
#include "Widgets/SToolTip.h"
#include "Widgets/SWindow.h"

namespace MCPPieTooltip::Internal
{
    TSharedPtr<FJsonObject> RectJson(double X, double Y, double W, double H)
    {
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
        Obj->SetNumberField(TEXT("x"), X);
        Obj->SetNumberField(TEXT("y"), Y);
        Obj->SetNumberField(TEXT("w"), W);
        Obj->SetNumberField(TEXT("h"), H);
        return Obj;
    }

    TSharedPtr<FJsonObject> PointJson(double X, double Y)
    {
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
        Obj->SetNumberField(TEXT("x"), X);
        Obj->SetNumberField(TEXT("y"), Y);
        return Obj;
    }

    bool ScreenToPieViewport(const FVector2D& Screen, FVector2D& OutViewport, FVector2D& OutPixelsPerDesktop)
    {
        MCPPieInput::Internal::FPieViewport Pie;
        if (!MCPPieInput::Internal::FindPieViewport(Pie) || !Pie.HasSlateViewport())
        {
            return false;
        }
        const FGeometry& Geometry = Pie.Widget->GetTickSpaceGeometry();
        const FVector2D AbsPos(Geometry.GetAbsolutePosition());
        const FVector2D AbsSize(Geometry.GetAbsoluteSize());
        const FIntPoint Pixels = Pie.SceneViewport->GetSizeXY();
        if (Pixels.X <= 0 || Pixels.Y <= 0 || AbsSize.X <= 0.0 || AbsSize.Y <= 0.0)
        {
            return false;
        }
        OutPixelsPerDesktop = FVector2D(Pixels.X / AbsSize.X, Pixels.Y / AbsSize.Y);
        OutViewport = (Screen - AbsPos) * OutPixelsPerDesktop;
        return true;
    }

    TSharedPtr<FJsonObject> TooltipSizeJson(const FVector2D& Size)
    {
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
        Obj->SetNumberField(TEXT("w"), Size.X);
        Obj->SetNumberField(TEXT("h"), Size.Y);
        return Obj;
    }

    /** The next widget up: the panel holding it, else the UserWidget whose tree it roots. */
    static UWidget* TooltipParentOf(const UWidget* Widget)
    {
        if (!Widget)
        {
            return nullptr;
        }
        if (UWidget* Panel = Widget->GetParent())
        {
            return Panel;
        }
        if (const UWidgetTree* Tree = Cast<UWidgetTree>(Widget->GetOuter()))
        {
            return Cast<UUserWidget>(Tree->GetOuter());
        }
        return nullptr;
    }

    FString WidgetPath(const UWidget* Widget)
    {
        TArray<FString> Names;
        // Bounded: a malformed outer chain must not loop forever.
        for (const UWidget* Cur = Widget; Cur && Names.Num() < 256; Cur = TooltipParentOf(Cur))
        {
            Names.Add(Cur->GetName());
        }
        Algo::Reverse(Names);
        return FString::Join(Names, TEXT("/"));
    }

    FString TooltipVisibilityName(ESlateVisibility Visibility)
    {
        return StaticEnum<ESlateVisibility>()->GetNameStringByValue(static_cast<int64>(Visibility));
    }

    /** Every widget from Widget up to its outermost parent reports IsVisible(). */
    bool TooltipChainVisible(const UWidget* Widget)
    {
        int32 Steps = 0;
        for (const UWidget* Cur = Widget; Cur && Steps < 256; Cur = TooltipParentOf(Cur), ++Steps)
        {
            if (!Cur->IsVisible())
            {
                return false;
            }
        }
        return true;
    }

    bool IsPieWorldWidget(UWidget* Widget)
    {
        if (!IsValid(Widget) || Widget->HasAnyFlags(RF_ClassDefaultObject | RF_ArchetypeObject | RF_BeginDestroyed))
        {
            return false;
        }
        const UWorld* World = Widget->GetWorld();
        return World && World->WorldType == EWorldType::PIE;
    }

    TSharedPtr<FJsonObject> DescribeGeometry(UWidget* Widget)
    {
        const FMCPWidgetGeometry Geo = UMCPPythonLibrary::GetWidgetGeometry(Widget);
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
        Obj->SetBoolField(TEXT("has_slate_widget"), Geo.bHasSlateWidget);
        Obj->SetBoolField(TEXT("laid_out"), Geo.bLaidOut);
        Obj->SetObjectField(TEXT("local_size"), TooltipSizeJson(Geo.LocalSize));
        Obj->SetObjectField(TEXT("desired_size"), TooltipSizeJson(Geo.DesiredSize));
        Obj->SetObjectField(TEXT("screen"), RectJson(Geo.ScreenPosition.X, Geo.ScreenPosition.Y, Geo.ScreenSize.X, Geo.ScreenSize.Y));
        Obj->SetBoolField(TEXT("has_pie_viewport"), Geo.bHasPieViewport);
        Obj->SetObjectField(TEXT("viewport"), RectJson(Geo.ViewportPosition.X, Geo.ViewportPosition.Y, Geo.ViewportSize.X, Geo.ViewportSize.Y));
        Obj->SetObjectField(TEXT("viewport_center"), PointJson(Geo.ViewportCenter.X, Geo.ViewportCenter.Y));
        Obj->SetBoolField(TEXT("center_in_viewport"), Geo.bCenterInViewport);
        Obj->SetStringField(TEXT("note"), Geo.Note);
        return Obj;
    }

    TSharedPtr<IToolTip> GetSlateToolTip(UWidget* Widget)
    {
        const TSharedPtr<SWidget> Slate = Widget ? Widget->GetCachedWidget() : nullptr;
        return Slate.IsValid() ? Slate->GetToolTip() : nullptr;
    }

    FString ToolTipTextOf(const TSharedPtr<IToolTip>& ToolTip)
    {
        if (!ToolTip.IsValid())
        {
            return FString();
        }
        const TSharedRef<SWidget> AsSlate = ToolTip->AsWidget();
        if (AsSlate->GetType() != FName(TEXT("SToolTip")))
        {
            return FString();
        }
        return static_cast<SToolTip&>(AsSlate.Get()).GetTextTooltip().ToString();
    }

    /** UTextBlock texts in a widget subtree (custom tooltip widgets), depth-first, capped. */
    static void CollectTooltipTexts(UWidget* Widget, TArray<TSharedPtr<FJsonValue>>& Out, int32 Depth)
    {
        if (!Widget || Depth > 16 || Out.Num() >= 32)
        {
            return;
        }
        if (const UTextBlock* Text = Cast<UTextBlock>(Widget))
        {
            Out.Add(MakeShared<FJsonValueString>(Text->GetText().ToString()));
        }
        if (const UPanelWidget* Panel = Cast<UPanelWidget>(Widget))
        {
            for (int32 i = 0; i < Panel->GetChildrenCount(); ++i)
            {
                CollectTooltipTexts(Panel->GetChildAt(i), Out, Depth + 1);
            }
        }
        else if (const UUserWidget* User = Cast<UUserWidget>(Widget))
        {
            if (User->WidgetTree)
            {
                CollectTooltipTexts(User->WidgetTree->RootWidget, Out, Depth + 1);
            }
        }
    }

    TSharedPtr<FJsonObject> DescribeToolTip(UWidget* Widget)
    {
        TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();

        // ── UMG: what the widget was given ──
        TSharedPtr<FJsonObject> Umg = MakeShared<FJsonObject>();
        const FString UmgText = Widget->GetToolTipText().ToString();
        const bool bTextBound = Widget->ToolTipTextDelegate.IsBound();
        const bool bWidgetBound = Widget->ToolTipWidgetDelegate.IsBound();
        UWidget* CustomWidget = Widget->GetToolTip();
        Umg->SetStringField(TEXT("tooltip_text"), UmgText);
        Umg->SetBoolField(TEXT("tooltip_text_bound"), bTextBound);
        Umg->SetBoolField(TEXT("tooltip_widget_bound"), bWidgetBound);
        if (CustomWidget)
        {
            TSharedPtr<FJsonObject> Custom = MakeShared<FJsonObject>();
            Custom->SetStringField(TEXT("name"), CustomWidget->GetName());
            Custom->SetStringField(TEXT("class"), CustomWidget->GetClass()->GetName());
            TArray<TSharedPtr<FJsonValue>> Texts;
            CollectTooltipTexts(CustomWidget, Texts, 0);
            Custom->SetArrayField(TEXT("texts"), Texts);
            Umg->SetObjectField(TEXT("tooltip_widget"), Custom);
        }
        else
        {
            Umg->SetField(TEXT("tooltip_widget"), MakeShared<FJsonValueNull>());
        }
        Obj->SetObjectField(TEXT("umg"), Umg);

        // ── Slate: what a hover would actually show ──
        TSharedPtr<FJsonObject> Slate = MakeShared<FJsonObject>();
        const TSharedPtr<SWidget> SlateWidget = Widget->GetCachedWidget();
        Slate->SetBoolField(TEXT("has_slate_widget"), SlateWidget.IsValid());
        const TSharedPtr<IToolTip> ToolTip = SlateWidget.IsValid() ? SlateWidget->GetToolTip() : nullptr;
        const bool bPresent = ToolTip.IsValid();
        const bool bEmpty = !bPresent || ToolTip->IsEmpty();
        Slate->SetBoolField(TEXT("present"), bPresent);
        Slate->SetBoolField(TEXT("empty"), bEmpty);
        FString Kind = TEXT("none");
        FString SlateText;
        if (bPresent)
        {
            Slate->SetBoolField(TEXT("interactive"), ToolTip->IsInteractive());
            if (bWidgetBound)
            {
                // FDelegateToolTip: AsWidget() would run the game's delegate and build a widget.
                Kind = TEXT("delegate_widget");
                Slate->SetStringField(TEXT("slate_type"), TEXT("FDelegateToolTip (not built by this read)"));
            }
            else
            {
                const TSharedRef<SWidget> AsSlate = ToolTip->AsWidget();
                Slate->SetStringField(TEXT("slate_type"), AsSlate->GetTypeAsString());
                SlateText = ToolTipTextOf(ToolTip);
                if (CustomWidget)
                {
                    Kind = TEXT("custom_widget");
                }
                else if (!SlateText.IsEmpty())
                {
                    Kind = TEXT("text");
                }
                else if (!bEmpty)
                {
                    Kind = AsSlate->GetType() == FName(TEXT("SToolTip")) ? TEXT("custom_widget") : TEXT("other");
                }
                else
                {
                    Kind = TEXT("empty");
                }
            }
        }
        Slate->SetStringField(TEXT("kind"), Kind);
        Slate->SetStringField(TEXT("text"), SlateText);
        Obj->SetObjectField(TEXT("slate"), Slate);

        // ── Summary ──
        Obj->SetBoolField(TEXT("has_tooltip"), bPresent && !bEmpty);
        Obj->SetBoolField(TEXT("custom_widget"), Kind == TEXT("custom_widget") || Kind == TEXT("delegate_widget"));
        // The text a hover shows: Slate's live text for a text tooltip; otherwise the UMG text.
        Obj->SetStringField(TEXT("text"), Kind == TEXT("text") ? SlateText : UmgText);
        Obj->SetBoolField(TEXT("umg_and_slate_text_agree"), Kind != TEXT("text") || SlateText == UmgText);
        return Obj;
    }

    struct FTooltipCandidate
    {
        UWidget* Widget = nullptr;
        FString Path;
    };

    /** Path segments of Requested equal the LAST segments of Candidate (case-insensitive). */
    static bool TooltipPathMatches(const TArray<FString>& Candidate, const TArray<FString>& Requested)
    {
        if (Requested.Num() == 0 || Requested.Num() > Candidate.Num())
        {
            return false;
        }
        const int32 Offset = Candidate.Num() - Requested.Num();
        for (int32 i = 0; i < Requested.Num(); ++i)
        {
            if (!Candidate[Offset + i].Equals(Requested[i], ESearchCase::IgnoreCase))
            {
                return false;
            }
        }
        return true;
    }

    TSharedPtr<FJsonObject> ResolveWidget(const TSharedPtr<FJsonObject>& Params, FResolvedWidget& Out)
    {
        FString Name, PathParam;
        const bool bHasName = Params.IsValid() && Params->TryGetStringField(TEXT("widget_name"), Name) && !Name.IsEmpty();
        const bool bHasPath = Params.IsValid() && Params->TryGetStringField(TEXT("widget_path"), PathParam) && !PathParam.IsEmpty();
        if (bHasName == bHasPath)
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Pass exactly one of 'widget_name' or 'widget_path'"),
                EMCPErrorCode::InvalidArgument,
                TEXT("widget_name is the UMG widget's object name (e.g. \"BtySel_10\"); widget_path is its chain of widget names, outermost first, '/'-separated — any trailing part of it is enough (\"TabBar/BtySel_10\"). pie_tooltip_read lists candidates with their paths when a name is ambiguous."));
        }

        MCPPieInput::Internal::FPieViewport Pie;
        if (!MCPPieInput::Internal::FindPieViewport(Pie))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("No PIE session is running"),
                EMCPErrorCode::NotInPie,
                TEXT("Start PIE (pie_start) and bring the UI up first; these tools read widgets that live in the PIE world."));
        }

        bool bIncludeUnconstructed = false;
        Params->TryGetBoolField(TEXT("include_unconstructed"), bIncludeUnconstructed);

        TArray<FString> Requested;
        if (bHasPath)
        {
            PathParam.ParseIntoArray(Requested, TEXT("/"), /*CullEmpty=*/true);
        }

        TArray<FTooltipCandidate> Matches;
        int32 SkippedUnconstructed = 0;
        for (TObjectIterator<UWidget> It; It; ++It)
        {
            UWidget* Candidate = *It;
            if (bHasName && !Candidate->GetName().Equals(Name, ESearchCase::IgnoreCase))
            {
                continue;
            }
            if (bHasPath && Requested.Num() > 0 && !Candidate->GetName().Equals(Requested.Last(), ESearchCase::IgnoreCase))
            {
                continue;
            }
            if (!IsPieWorldWidget(Candidate))
            {
                continue;
            }
            const FString CandidatePath = WidgetPath(Candidate);
            if (bHasPath)
            {
                TArray<FString> Segments;
                CandidatePath.ParseIntoArray(Segments, TEXT("/"), true);
                if (!TooltipPathMatches(Segments, Requested))
                {
                    continue;
                }
            }
            if (!bIncludeUnconstructed && !Candidate->GetCachedWidget().IsValid())
            {
                ++SkippedUnconstructed;
                continue;
            }
            Matches.Add({ Candidate, CandidatePath });
        }
        Matches.Sort([](const FTooltipCandidate& A, const FTooltipCandidate& B) { return A.Path < B.Path; });

        const FString What = bHasName ? FString::Printf(TEXT("widget_name '%s'"), *Name) : FString::Printf(TEXT("widget_path '%s'"), *PathParam);
        if (Matches.Num() == 0)
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("No UMG widget in the PIE world matches %s%s"), *What,
                    SkippedUnconstructed > 0 ? *FString::Printf(TEXT(" (%d match(es) have no Slate widget — never displayed; pass include_unconstructed:true to read them)"), SkippedUnconstructed) : TEXT("")),
                EMCPErrorCode::NodeNotFound,
                TEXT("Names are UMG object names (GetName), exact apart from case — the names a C++ ConstructWidget call or the widget designer gave. Open the UI first; a widget built only when a panel opens does not exist before that."));
            Err->SetNumberField(TEXT("unconstructed_matches"), SkippedUnconstructed);
            return Err;
        }

        int32 Index = INDEX_NONE;
        double IndexNumber = 0.0;
        if (Params->TryGetNumberField(TEXT("index"), IndexNumber))
        {
            Index = static_cast<int32>(IndexNumber);
            if (Index < 0 || Index >= Matches.Num() || static_cast<double>(Index) != IndexNumber)
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("index %g is out of range: %d widget(s) match %s"), IndexNumber, Matches.Num(), *What),
                    EMCPErrorCode::OutOfRange,
                    TEXT("index is 0-based into the matches sorted by widget_path; call without index to list them."));
            }
        }
        else if (Matches.Num() > 1)
        {
            TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("%d widgets in the PIE world match %s"), Matches.Num(), *What),
                EMCPErrorCode::AmbiguousTarget,
                TEXT("Pick one: pass a longer widget_path (any trailing part of a candidate's path) or index (0-based, in the order of candidates[])."));
            TArray<TSharedPtr<FJsonValue>> Candidates;
            for (int32 i = 0; i < Matches.Num() && i < 50; ++i)
            {
                const FMCPWidgetGeometry Geo = UMCPPythonLibrary::GetWidgetGeometry(Matches[i].Widget);
                TSharedPtr<FJsonObject> C = MakeShared<FJsonObject>();
                C->SetNumberField(TEXT("index"), i);
                C->SetStringField(TEXT("path"), Matches[i].Path);
                C->SetStringField(TEXT("class"), Matches[i].Widget->GetClass()->GetName());
                C->SetBoolField(TEXT("chain_visible"), TooltipChainVisible(Matches[i].Widget));
                C->SetBoolField(TEXT("laid_out"), Geo.bLaidOut);
                Candidates.Add(MakeShared<FJsonValueObject>(C));
            }
            Err->SetArrayField(TEXT("candidates"), Candidates);
            Err->SetNumberField(TEXT("match_count"), Matches.Num());
            return Err;
        }
        else
        {
            Index = 0;
        }

        Out.Widget = Matches[Index].Widget;
        Out.Path = Matches[Index].Path;
        Out.MatchCount = Matches.Num();
        return nullptr;
    }
}
