// Every Fab URL and request/response shape the fab_* commands depend on — in ONE place, so a
// change on Epic's side is a change here. Part of the fab_* commands — map in MCPFabCommands.cpp.
//
//   Library page   GET  https://www.fab.com/e/accounts/{accountId}/ue/library?count=N[&cursor="…"]
//                  The request UE 5.7's own Fab plugin makes (Plugins/Fab/Source/Fab/Private/Teds/
//                  FabMyFolderIntegration.cpp:65-76): bearer = the EOS user access token, JSON
//                  {results[], cursors{next}}.
//   Manifest       POST https://www.fab.com/e/artifacts/{artifactId}/manifest
//                  body {"item_id": <assetId>, "namespace": <assetNamespace>, "platform": "Windows"}
//                  UNDOCUMENTED. No engine code calls it (the Fab web page does, and hands the plugin
//                  the result as AddToProject's DownloadUrl + DistributionPointBaseUrls,
//                  FabBrowserApi.cpp:38-80). Shape as an open-source client parses it:
//                  {downloadInfo:[{artifactId, buildVersion, distributionPointBaseUrls[],
//                  distributionPoints:[{manifestUrl, signatureExpiration}], …}]}. If Epic changes it,
//                  ParseManifestResponse fails with a message that says so.
//
// Redaction: nothing returned from here contains the token; error text quoting a response body
// goes through Redact (bearer values, Epic "eg1~" tokens, JWT-shaped strings, URL queries).

#include "MCPFab_Internal.h"

#include "HttpModule.h"
#include "Interfaces/IHttpResponse.h"
#include "Internationalization/Regex.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"

namespace MCPFab
{
    namespace
    {
        const TCHAR* const FabBase = TEXT("https://www.fab.com");
        constexpr float RequestTimeoutSeconds = 60.f;

        const TCHAR* PlatformName()
        {
#if PLATFORM_WINDOWS
            return TEXT("Windows");
#elif PLATFORM_MAC
            return TEXT("Mac");
#else
            return TEXT("Linux");
#endif
        }

        void SetAuth(const TSharedRef<IHttpRequest, ESPMode::ThreadSafe>& Request, const FSession& Session)
        {
            FString Header = TEXT("Bearer ") + Session.Token;
            Request->SetHeader(TEXT("Authorization"), Header);
            ScrubString(Header);
        }

        /** Replace every match of Pattern in In with Replacement(match). */
        FString ReplaceAll(const FString& In, const TCHAR* Pattern, TFunctionRef<FString(const FString&)> Replacement)
        {
            const FRegexPattern Re(Pattern);
            FRegexMatcher M(Re, In);
            FString Out;
            int32 Last = 0;
            while (M.FindNext())
            {
                const int32 Begin = M.GetMatchBeginning();
                const int32 End = M.GetMatchEnding();
                Out += In.Mid(Last, Begin - Last);
                Out += Replacement(In.Mid(Begin, End - Begin));
                Last = End;
            }
            Out += In.Mid(Last);
            return Out;
        }
    }

    FString Redact(const FString& In)
    {
        FString S = ReplaceAll(In, TEXT("[Bb]earer\\s+[^\\s\"',;]+"), [](const FString&) { return FString(TEXT("Bearer [redacted]")); });
        S = ReplaceAll(S, TEXT("eg1~[A-Za-z0-9._~+/=-]+"), [](const FString&) { return FString(TEXT("[redacted-token]")); });
        S = ReplaceAll(S, TEXT("eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+"), [](const FString&) { return FString(TEXT("[redacted-jwt]")); });
        S = ReplaceAll(S, TEXT("https?://[^\\s\"'?]+\\?[^\\s\"']*"), [](const FString& Url)
        {
            int32 Q = INDEX_NONE;
            Url.FindChar(TEXT('?'), Q);
            return Q == INDEX_NONE ? Url : Url.Left(Q) + TEXT("?[redacted]");
        });
        return S;
    }

    FString HostOf(const FString& Url)
    {
        FString Rest = Url;
        int32 Scheme = Rest.Find(TEXT("://"));
        if (Scheme != INDEX_NONE)
        {
            Rest = Rest.Mid(Scheme + 3);
        }
        int32 Cut = INDEX_NONE;
        for (const TCHAR C : { TEXT('/'), TEXT('?'), TEXT('#') })
        {
            int32 I = INDEX_NONE;
            if (Rest.FindChar(C, I) && (Cut == INDEX_NONE || I < Cut))
            {
                Cut = I;
            }
        }
        return Cut == INDEX_NONE ? Rest : Rest.Left(Cut);
    }

    TSharedRef<IHttpRequest, ESPMode::ThreadSafe> MakeLibraryRequest(const FSession& Session, int32 Count, const FString& Cursor)
    {
        // Cursor quoting copies the engine's own request (FabMyFolderIntegration.cpp:57-71).
        const FString CursorPart = Cursor.IsEmpty() ? FString() : FString::Printf(TEXT("&cursor=\"%s\""), *Cursor);
        TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Request = FHttpModule::Get().CreateRequest();
        Request->SetVerb(TEXT("GET"));
        Request->SetURL(FString::Printf(TEXT("%s/e/accounts/%s/ue/library?count=%d%s"), FabBase, *Session.AccountId, Count, *CursorPart));
        Request->SetHeader(TEXT("accept"), TEXT("application/json"));
        SetAuth(Request, Session);
        Request->SetTimeout(RequestTimeoutSeconds);
        return Request;
    }

    TSharedRef<IHttpRequest, ESPMode::ThreadSafe> MakeManifestRequest(
        const FSession& Session, const FString& ArtifactId, const FString& AssetId, const FString& Namespace)
    {
        TSharedRef<FJsonObject> Body = MakeShared<FJsonObject>();
        Body->SetStringField(TEXT("item_id"), AssetId);
        Body->SetStringField(TEXT("namespace"), Namespace);
        Body->SetStringField(TEXT("platform"), PlatformName());
        FString BodyText;
        const TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&BodyText);
        FJsonSerializer::Serialize(Body, Writer);

        TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Request = FHttpModule::Get().CreateRequest();
        Request->SetVerb(TEXT("POST"));
        Request->SetURL(FString::Printf(TEXT("%s/e/artifacts/%s/manifest"), FabBase, *ArtifactId)); // charset checked by the caller
        Request->SetHeader(TEXT("accept"), TEXT("application/json"));
        Request->SetHeader(TEXT("Content-Type"), TEXT("application/json"));
        Request->SetContentAsString(BodyText);
        SetAuth(Request, Session);
        Request->SetTimeout(RequestTimeoutSeconds);
        return Request;
    }

    FManifestInfo ParseManifestResponse(const FString& BodyText, const FString& ArtifactId)
    {
        FManifestInfo Info;
        const FString Changed = TEXT(
            " Fab's manifest endpoint (POST /e/artifacts/{id}/manifest) is undocumented and may have changed; "
            "the parser is MCPFab::ParseManifestResponse in MCPFabEndpoints.cpp (see docs/USAGE.md §2.25).");
        TSharedPtr<FJsonObject> Root;
        const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(BodyText);
        if (!FJsonSerializer::Deserialize(Reader, Root) || !Root.IsValid())
        {
            Info.Error = TEXT("The manifest answer is not a JSON object.") + Changed;
            return Info;
        }
        const TArray<TSharedPtr<FJsonValue>>* Infos = nullptr;
        if (!Root->TryGetArrayField(TEXT("downloadInfo"), Infos) || !Infos || Infos->Num() == 0)
        {
            Info.Error = TEXT("The manifest answer has no downloadInfo[] entries.") + Changed;
            return Info;
        }
        TSharedPtr<FJsonObject> Chosen;
        for (const TSharedPtr<FJsonValue>& V : *Infos)
        {
            const TSharedPtr<FJsonObject>* O = nullptr;
            if (!V.IsValid() || !V->TryGetObject(O) || !O)
            {
                continue;
            }
            FString Id;
            (*O)->TryGetStringField(TEXT("artifactId"), Id);
            if (!Chosen.IsValid() || Id == ArtifactId)
            {
                Chosen = *O;
            }
            if (Id == ArtifactId)
            {
                break;
            }
        }
        if (!Chosen.IsValid())
        {
            Info.Error = TEXT("downloadInfo[] holds no objects.") + Changed;
            return Info;
        }
        Chosen->TryGetStringField(TEXT("buildVersion"), Info.BuildVersion);
        const TArray<TSharedPtr<FJsonValue>>* Points = nullptr;
        if (Chosen->TryGetArrayField(TEXT("distributionPoints"), Points) && Points)
        {
            for (const TSharedPtr<FJsonValue>& V : *Points)
            {
                const TSharedPtr<FJsonObject>* O = nullptr;
                FString Url;
                if (V.IsValid() && V->TryGetObject(O) && O && (*O)->TryGetStringField(TEXT("manifestUrl"), Url) && !Url.IsEmpty())
                {
                    Info.ManifestUrl = Url;
                    break;
                }
            }
        }
        const TArray<TSharedPtr<FJsonValue>>* Bases = nullptr;
        if (Chosen->TryGetArrayField(TEXT("distributionPointBaseUrls"), Bases) && Bases)
        {
            for (const TSharedPtr<FJsonValue>& V : *Bases)
            {
                FString Url;
                if (V.IsValid() && V->TryGetString(Url) && !Url.IsEmpty())
                {
                    Info.BaseUrls.Add(Url);
                }
            }
        }
        if (Info.ManifestUrl.IsEmpty() || Info.BaseUrls.Num() == 0)
        {
            Info.Error = FString::Printf(
                TEXT("The manifest answer lacks %s."),
                Info.ManifestUrl.IsEmpty() ? TEXT("distributionPoints[].manifestUrl") : TEXT("distributionPointBaseUrls[]")) + Changed;
            return Info;
        }
        Info.bOk = true;
        return Info;
    }

    FString DescribeHttpFailure(const TCHAR* What, FHttpResponsePtr Response, bool bConnected)
    {
        if (!bConnected || !Response.IsValid())
        {
            return FString::Printf(TEXT("%s: no response from www.fab.com (network error or timeout)."), What);
        }
        const int32 Code = Response->GetResponseCode();
        FString Body = Response->GetContentAsString().Left(600);
        Body = Redact(Body);
        FString Why;
        if (Code == 401)
        {
            Why = TEXT(" The Fab session is not accepted - the owner signs in again with Fab.Login.");
        }
        else if (Code == 403)
        {
            Why = TEXT(" Fab refused it - the session may have expired, or the account may not own this listing.");
        }
        else if (Code == 404)
        {
            Why = TEXT(" Fab does not know this resource - the id may be wrong, or the endpoint may have moved.");
        }
        return FString::Printf(TEXT("%s: HTTP %d.%s Body (redacted, first 600 chars): %s"), What, Code, *Why, *Body);
    }
}
