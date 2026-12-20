// fab_* commands: the owner's online Fab library and pack downloads, through UE's Fab plugin.
// Implementation split across 3 .cpp files:
//   MCPFabCommands.cpp   — this file: the five handlers and the job records
//   MCPFabSession.cpp    — is a Fab session live; its token + account id (never serialised)
//   MCPFabEndpoints.cpp  — every Fab URL / request body / response shape, and redaction
// Design: Commands/MCPFabCommands.h. Shared declarations: MCPFab_Internal.h.
//
// Engine references (UE 5.7), read before writing this file:
//   - Plugins/Fab/Source/Fab/Public/FabDownloader.h (FAB_API): FFabDownloadRequest(AssetID,
//     "<manifestUrl>,<baseUrl>[,<baseUrl>…]", InstallDir, EFabDownloadType::BuildPatchRequest);
//     ExecuteRequest() queues it (FFabDownloadQueue, 2 at a time, raw pointer — so the request is
//     kept alive in its job until the editor exits); OnDownloadProgress / OnDownloadComplete
//     broadcast FFabDownloadStats {PercentComplete, CompletedBytes, TotalBytes, bIsSuccess,
//     DownloadedFiles}. FabDownloader.cpp:150-260: it fetches the manifest, refuses a pack that
//     contains a .uproject or .uplugin, and installs with BuildPatchServices in
//     NonDestructiveInstall mode, staging under Fab's cache folder. The install directory here
//     is always an EMPTY harness cache folder — nothing that exists is overwritten.
//   - Plugins/Fab/Source/Fab/Private/Workflows/PackImportWorkflow.cpp:61-66: the manifest's files
//     are "Content/<Folder>/…", the layout the launcher's FabLibrary cache has too.

#include "Commands/MCPFabCommands.h"
#include "MCPFab_Internal.h"
#include "Commands/MCPCommonUtils.h"

#include "FabDownloader.h"
#include "Async/Async.h"
#include "HAL/FileManager.h"
#include "Interfaces/IHttpResponse.h"
#include "Misc/FileHelper.h"
#include "Misc/Guid.h"
#include "Misc/Paths.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"

namespace MCPFab
{
    namespace
    {
        TMap<FString, TSharedPtr<FJob>>& Jobs()
        {
            static TMap<FString, TSharedPtr<FJob>> Map;
            return Map;
        }
    }

    FJob& NewJob(const FString& Kind)
    {
        TSharedPtr<FJob> Job = MakeShared<FJob>();
        Job->Id = FGuid::NewGuid().ToString(EGuidFormats::DigitsLower);
        Job->Kind = Kind;
        Job->StartedAt = FPlatformTime::Seconds();
        Jobs().Add(Job->Id, Job);
        return *Job;
    }

    FJob* FindJob(const FString& Id)
    {
        TSharedPtr<FJob>* Found = Jobs().Find(Id);
        return Found ? Found->Get() : nullptr;
    }

    void FailJob(const FString& Id, const FString& Error, const FString& Code)
    {
        if (FJob* Job = FindJob(Id))
        {
            Job->State = EJobState::Failed;
            Job->Error = Redact(Error);
            Job->ErrorCode = Code;
            Job->FinishedAt = FPlatformTime::Seconds();
        }
    }

    void FinishJob(const FString& Id, const TSharedPtr<FJsonObject>& Result)
    {
        if (FJob* Job = FindJob(Id))
        {
            Job->State = EJobState::Done;
            Job->Result = Result;
            Job->Percent = 100.f;
            Job->FinishedAt = FPlatformTime::Seconds();
        }
    }
}

// Helpers live in MCPFab's anonymous namespace so unity builds cannot collide them with other files'.
namespace MCPFab { namespace
{
    const TCHAR* const CodeInternal = TEXT("internal");
    const TCHAR* const CodeDisabled = TEXT("feature_disabled");

    TSharedPtr<FJsonObject> Ticket(const FJob& Job)
    {
        TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
        R->SetStringField(TEXT("job_id"), Job.Id);
        R->SetStringField(TEXT("kind"), Job.Kind);
        R->SetStringField(TEXT("state"), TEXT("running"));
        R->SetStringField(TEXT("poll"), TEXT("fab_remote_job_status"));
        return R;
    }

    /** Session with token, or the error to return. The caller scrubs Session.Token. */
    TSharedPtr<FJsonObject> RequireSession(FSession& Session)
    {
        Resolve(Session, /*bWantToken=*/true);
        if (Session.bLoggedIn)
        {
            return nullptr;
        }
        return FMCPCommonUtils::CreateErrorResponse(
            Session.Reason, EMCPErrorCode::FeatureDisabled,
            TEXT("Nothing was requested. fab_login_status reports the session; the owner signs in with Fab.Login in the editor console."));
    }

    TSharedPtr<FJsonObject> ParseJsonObject(const FString& Text)
    {
        TSharedPtr<FJsonObject> Obj;
        const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Text);
        return FJsonSerializer::Deserialize(Reader, Obj) ? Obj : nullptr;
    }

    /** `…/listings/<uid>` → uid (lower case), else empty. */
    FString ListingUidFromUrl(const FString& Url)
    {
        const int32 At = Url.Find(TEXT("/listings/"));
        if (At == INDEX_NONE)
        {
            return FString();
        }
        FString Rest = Url.Mid(At + 10);
        int32 Cut = INDEX_NONE;
        for (const TCHAR C : { TEXT('/'), TEXT('?'), TEXT('#') })
        {
            int32 I = INDEX_NONE;
            if (Rest.FindChar(C, I) && (Cut == INDEX_NONE || I < Cut))
            {
                Cut = I;
            }
        }
        return (Cut == INDEX_NONE ? Rest : Rest.Left(Cut)).ToLower();
    }

    bool SafeId(const FString& S)
    {
        if (S.IsEmpty() || S.Len() > 128)
        {
            return false;
        }
        for (const TCHAR C : S)
        {
            if (!FChar::IsAlnum(C) && C != TEXT('-') && C != TEXT('_') && C != TEXT('.'))
            {
                return false;
            }
        }
        return true;
    }

    // ── Library pages ─────────────────────────────────────────────────────────

    /** Issue one library page; OnPage(JobId, Page) runs on success, the job fails otherwise. */
    void RequestLibraryPage(const FString& JobId, int32 Count, const FString& Cursor,
                            TFunction<void(const FString&, const TSharedPtr<FJsonObject>&)> OnPage)
    {
        FSession Session;
        if (RequireSession(Session).IsValid())
        {
            FailJob(JobId, Session.Reason, CodeDisabled);
            return;
        }
        TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Request = MakeLibraryRequest(Session, Count, Cursor);
        ScrubString(Session.Token);
        Request->OnProcessRequestComplete().BindLambda(
            [JobId, OnPage = MoveTemp(OnPage)](FHttpRequestPtr, FHttpResponsePtr Response, bool bConnected)
            {
                if (!bConnected || !Response.IsValid() || Response->GetResponseCode() != 200)
                {
                    FailJob(JobId, DescribeHttpFailure(TEXT("Fab library request"), Response, bConnected), CodeInternal);
                    return;
                }
                TSharedPtr<FJsonObject> Page = ParseJsonObject(Response->GetContentAsString());
                if (!Page.IsValid() || !Page->HasTypedField<EJson::Array>(TEXT("results")))
                {
                    FailJob(JobId, TEXT("Fab library answer has no results[] - the endpoint's shape changed (MCPFabEndpoints.cpp)."), CodeInternal);
                    return;
                }
                OnPage(JobId, Page);
            });
        Request->ProcessRequest();
    }

    FString NextCursor(const TSharedPtr<FJsonObject>& Page)
    {
        const TSharedPtr<FJsonObject>* Cursors = nullptr;
        FString Next;
        if (Page->TryGetObjectField(TEXT("cursors"), Cursors) && Cursors)
        {
            (*Cursors)->TryGetStringField(TEXT("next"), Next);
        }
        return Next;
    }

    void DetailPage(const FString& JobId, const FString& Query, int32 PageIndex, int32 MaxPages, const FString& Cursor)
    {
        RequestLibraryPage(JobId, 100, Cursor, [Query, PageIndex, MaxPages](const FString& Id, const TSharedPtr<FJsonObject>& Page)
        {
            for (const TSharedPtr<FJsonValue>& V : Page->GetArrayField(TEXT("results")))
            {
                const TSharedPtr<FJsonObject>* O = nullptr;
                if (!V.IsValid() || !V->TryGetObject(O) || !O)
                {
                    continue;
                }
                FString AssetId, Url;
                (*O)->TryGetStringField(TEXT("assetId"), AssetId);
                (*O)->TryGetStringField(TEXT("url"), Url);
                const FString FromUrl = ListingUidFromUrl(Url);
                const bool bByUrl = !FromUrl.IsEmpty() && FromUrl.StartsWith(Query);
                const bool bByAsset = AssetId.ToLower().StartsWith(Query);
                if (bByUrl || bByAsset)
                {
                    TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
                    R->SetBoolField(TEXT("found"), true);
                    R->SetStringField(TEXT("matched_by"), bByUrl ? TEXT("listing_url") : TEXT("asset_id"));
                    R->SetStringField(TEXT("listing_uid"), FromUrl);
                    R->SetObjectField(TEXT("listing"), *O);
                    R->SetNumberField(TEXT("pages_scanned"), PageIndex + 1);
                    FinishJob(Id, R);
                    return;
                }
            }
            const FString Next = NextCursor(Page);
            if (Next.IsEmpty() || PageIndex + 1 >= MaxPages)
            {
                TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
                R->SetBoolField(TEXT("found"), false);
                R->SetNumberField(TEXT("pages_scanned"), PageIndex + 1);
                R->SetBoolField(TEXT("library_exhausted"), Next.IsEmpty());
                FinishJob(Id, R);
                return;
            }
            if (FJob* Job = FindJob(Id))
            {
                Job->Phase = FString::Printf(TEXT("page %d"), PageIndex + 2);
            }
            DetailPage(Id, Query, PageIndex + 1, MaxPages, Next);
        });
    }

    // ── Download ──────────────────────────────────────────────────────────────

    struct FDownloadArgs
    {
        FString ListingUid, AssetId, Namespace, ArtifactId, Title, DestDir, BuildVersion;
        TArray<FString> EngineVersions;
    };

    void WriteMarker(const FDownloadArgs& A, const FFabDownloadStats& Stats)
    {
        TSharedRef<FJsonObject> M = MakeShared<FJsonObject>();
        M->SetStringField(TEXT("schema"), TEXT("mcp.fab.cache.v1"));
        M->SetStringField(TEXT("listing_uid"), A.ListingUid);
        M->SetStringField(TEXT("asset_id"), A.AssetId);
        M->SetStringField(TEXT("namespace"), A.Namespace);
        M->SetStringField(TEXT("title"), A.Title);
        M->SetStringField(TEXT("artifact_id"), A.ArtifactId);
        M->SetStringField(TEXT("build_version"), A.BuildVersion);
        TArray<TSharedPtr<FJsonValue>> Engines;
        for (const FString& E : A.EngineVersions) Engines.Add(MakeShared<FJsonValueString>(E));
        M->SetArrayField(TEXT("engine_versions"), Engines);
        M->SetStringField(TEXT("completed_at"), FDateTime::UtcNow().ToIso8601());
        M->SetNumberField(TEXT("total_bytes"), static_cast<double>(Stats.TotalBytes));
        TArray<TSharedPtr<FJsonValue>> Files;
        for (const FString& F : Stats.DownloadedFiles) Files.Add(MakeShared<FJsonValueString>(F));
        M->SetArrayField(TEXT("files"), Files);
        FString Text;
        const TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&Text);
        FJsonSerializer::Serialize(M, Writer);
        FFileHelper::SaveStringToFile(Text, *FPaths::Combine(A.DestDir, TEXT(".mcpfab.json")), FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
    }

    void StartInstall(const FString& JobId, const FDownloadArgs& A, FManifestInfo Info)
    {
        FJob* Job = FindJob(JobId);
        if (!Job)
        {
            return;
        }
        Job->Phase = TEXT("install");
        IFileManager::Get().MakeDirectory(*A.DestDir, /*Tree=*/true);
        FString DownloadUrl = Info.ManifestUrl + TEXT(",") + FString::Join(Info.BaseUrls, TEXT(","));
        TSharedPtr<FFabDownloadRequest> Request = MakeShared<FFabDownloadRequest>(
            A.AssetId, DownloadUrl, A.DestDir, EFabDownloadType::BuildPatchRequest);
        ScrubString(DownloadUrl);
        ScrubString(Info.ManifestUrl);
        Job->Download = Request;
        Request->OnDownloadProgress().AddLambda([JobId](const FFabDownloadRequest*, const FFabDownloadStats& Stats)
        {
            if (FJob* J = FindJob(JobId))
            {
                J->Percent = Stats.PercentComplete;
                J->CompletedBytes = Stats.CompletedBytes;
                J->TotalBytes = Stats.TotalBytes;
            }
        });
        Request->OnDownloadComplete().AddLambda([JobId, A](const FFabDownloadRequest*, const FFabDownloadStats& InStats)
        {
            // The job map is game-thread state; BuildPatchServices' completion delegate is not
            // documented to fire on the game thread, so hop there with a copy of the stats.
            AsyncTask(ENamedThreads::GameThread, [JobId, A, Stats = InStats]()
            {
                if (!Stats.bIsSuccess || Stats.DownloadedFiles.Num() == 0)
                {
                    FailJob(JobId,
                        TEXT("Fab's downloader did not complete the install (cancelled, a network/manifest failure, or the pack contains a .uproject/.uplugin, which Fab refuses to add to a project). See LogFab in the editor log. The cache folder may hold a partial install: ") + A.DestDir,
                        CodeInternal);
                    return;
                }
                // FabDownloader.cpp:229-240 reports success when the installer finishes without
                // checking the installer for errors, so every manifest file must be on disk.
                int32 Missing = 0;
                FString FirstMissing;
                for (const FString& F : Stats.DownloadedFiles)
                {
                    if (!IFileManager::Get().FileExists(*FPaths::Combine(A.DestDir, F)))
                    {
                        if (Missing++ == 0) FirstMissing = F;
                    }
                }
                if (Missing > 0)
                {
                    FailJob(JobId, FString::Printf(
                        TEXT("Fab's downloader reported success but %d of %d manifest files are not in %s (first: %s). See LogBuildPatchServices / LogFab in the editor log; remove the folder before retrying."),
                        Missing, Stats.DownloadedFiles.Num(), *A.DestDir, *FirstMissing), CodeInternal);
                    return;
                }
                WriteMarker(A, Stats);
                TSet<FString> Tops;
                for (const FString& F : Stats.DownloadedFiles)
                {
                    TArray<FString> Parts;
                    F.Replace(TEXT("\\"), TEXT("/")).ParseIntoArray(Parts, TEXT("/"));
                    if (Parts.Num() >= 2 && Parts[0] == TEXT("Content")) Tops.Add(Parts[1]);
                }
                TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
                R->SetStringField(TEXT("dest_dir"), A.DestDir);
                R->SetNumberField(TEXT("files"), Stats.DownloadedFiles.Num());
                R->SetNumberField(TEXT("total_bytes"), static_cast<double>(Stats.TotalBytes));
                TArray<TSharedPtr<FJsonValue>> TopVals;
                for (const FString& T : Tops) TopVals.Add(MakeShared<FJsonValueString>(T));
                R->SetArrayField(TEXT("top_folders"), TopVals);
                R->SetStringField(TEXT("marker"), FPaths::Combine(A.DestDir, TEXT(".mcpfab.json")));
                FinishJob(JobId, R);
            });
        });
        Request->ExecuteRequest();
    }
} } // namespace MCPFab::(anonymous)

namespace MCPFabCommands
{
    using namespace MCPFab;

    TSharedPtr<FJsonObject> HandleLoginStatus(const TSharedPtr<FJsonObject>& Params)
    {
        FSession Session;
        Resolve(Session, /*bWantToken=*/false);
        TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
        R->SetBoolField(TEXT("fab_plugin_loaded"), Session.bFabLoaded);
        R->SetBoolField(TEXT("production_environment"), Session.bProdEnvironment);
        R->SetBoolField(TEXT("custom_token_configured"), Session.bCustomToken);
        R->SetNumberField(TEXT("eos_signed_in_accounts"), Session.EosAccounts);
        R->SetBoolField(TEXT("logged_in"), Session.bLoggedIn);
        if (Session.bLoggedIn && Session.ExpiresInSeconds >= 0.0)
        {
            R->SetNumberField(TEXT("token_expires_in_seconds"), FMath::RoundToDouble(Session.ExpiresInSeconds));
        }
        if (!Session.bLoggedIn)
        {
            R->SetStringField(TEXT("reason"), Session.Reason);
            R->SetStringField(TEXT("owner_action"), TEXT("Type Fab.Login in the editor console and complete the sign-in in the browser window it opens."));
        }
        return R;
    }

    TSharedPtr<FJsonObject> HandleRemoteLibraryList(const TSharedPtr<FJsonObject>& Params)
    {
        int32 Count = 50;
        FString Cursor;
        if (Params.IsValid())
        {
            Params->TryGetNumberField(TEXT("count"), Count);
            Params->TryGetStringField(TEXT("cursor"), Cursor);
        }
        Count = FMath::Clamp(Count, 1, 100);
        FSession Probe;
        Resolve(Probe, false);
        if (!Probe.bLoggedIn)
        {
            return FMCPCommonUtils::CreateErrorResponse(Probe.Reason, EMCPErrorCode::FeatureDisabled,
                TEXT("Nothing was requested. The owner signs in with Fab.Login in the editor console."));
        }
        FJob& Job = NewJob(TEXT("library_page"));
        const FString JobId = Job.Id;
        TSharedPtr<FJsonObject> T = Ticket(Job);
        RequestLibraryPage(JobId, Count, Cursor, [](const FString& Id, const TSharedPtr<FJsonObject>& Page)
        {
            TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
            R->SetArrayField(TEXT("results"), Page->GetArrayField(TEXT("results")));
            R->SetStringField(TEXT("next_cursor"), NextCursor(Page));
            FinishJob(Id, R);
        });
        return T;
    }

    TSharedPtr<FJsonObject> HandleRemoteAssetDetail(const TSharedPtr<FJsonObject>& Params)
    {
        FString Query;
        int32 MaxPages = 30;
        if (Params.IsValid())
        {
            Params->TryGetStringField(TEXT("listing_uid"), Query);
            Params->TryGetNumberField(TEXT("max_pages"), MaxPages);
        }
        Query = Query.TrimStartAndEnd().ToLower();
        if (Query.Len() < 8)
        {
            return FMCPCommonUtils::CreateErrorResponse(TEXT("listing_uid must be a full uid or a prefix of at least 8 characters"),
                EMCPErrorCode::InvalidArgument);
        }
        MaxPages = FMath::Clamp(MaxPages, 1, 100);
        FSession Probe;
        Resolve(Probe, false);
        if (!Probe.bLoggedIn)
        {
            return FMCPCommonUtils::CreateErrorResponse(Probe.Reason, EMCPErrorCode::FeatureDisabled,
                TEXT("Nothing was requested. The owner signs in with Fab.Login in the editor console."));
        }
        FJob& Job = NewJob(TEXT("asset_detail"));
        Job.Phase = TEXT("page 1");
        const FString JobId = Job.Id;
        TSharedPtr<FJsonObject> T = Ticket(Job);
        DetailPage(JobId, Query, 0, MaxPages, FString());
        return T;
    }

    TSharedPtr<FJsonObject> HandleRemoteDownload(const TSharedPtr<FJsonObject>& Params)
    {
        if (!Params.IsValid())
        {
            return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing params"), EMCPErrorCode::InvalidArgument);
        }
        const bool bDryRun = FMCPCommonUtils::ParseDryRun(Params);
        FDownloadArgs A;
        Params->TryGetStringField(TEXT("listing_uid"), A.ListingUid);
        Params->TryGetStringField(TEXT("asset_id"), A.AssetId);
        Params->TryGetStringField(TEXT("namespace"), A.Namespace);
        Params->TryGetStringField(TEXT("artifact_id"), A.ArtifactId);
        Params->TryGetStringField(TEXT("title"), A.Title);
        Params->TryGetStringField(TEXT("dest_dir"), A.DestDir);
        Params->TryGetStringField(TEXT("build_version"), A.BuildVersion);
        Params->TryGetStringArrayField(TEXT("engine_versions"), A.EngineVersions);

        if (!SafeId(A.ArtifactId) || !SafeId(A.AssetId) || !SafeId(A.ListingUid) || (!A.Namespace.IsEmpty() && !SafeId(A.Namespace)))
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("listing_uid, asset_id and artifact_id are required ids (letters, digits, - _ .); namespace likewise when given"),
                EMCPErrorCode::InvalidArgument);
        }
        if (A.DestDir.IsEmpty() || FPaths::IsRelative(A.DestDir))
        {
            return FMCPCommonUtils::CreateErrorResponse(TEXT("dest_dir must be an absolute path"), EMCPErrorCode::InvalidPath);
        }
        FPaths::NormalizeDirectoryName(A.DestDir);
        if (IFileManager::Get().DirectoryExists(*A.DestDir))
        {
            bool bEmpty = true;
            IFileManager::Get().IterateDirectory(*A.DestDir, [&bEmpty](const TCHAR*, bool) { bEmpty = false; return false; });
            if (!bEmpty)
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("dest_dir is not empty: %s - a download never installs over existing files"), *A.DestDir),
                    EMCPErrorCode::NameCollision,
                    TEXT("Nothing was requested. Remove the folder (a partial earlier download) or choose another, then retry."));
            }
        }
        else if (IFileManager::Get().FileExists(*A.DestDir))
        {
            return FMCPCommonUtils::CreateErrorResponse(TEXT("dest_dir is a file"), EMCPErrorCode::InvalidPath);
        }

        FSession Probe;
        Resolve(Probe, false);
        if (!Probe.bLoggedIn)
        {
            return FMCPCommonUtils::CreateErrorResponse(Probe.Reason, EMCPErrorCode::FeatureDisabled,
                TEXT("Nothing was requested. The owner signs in with Fab.Login in the editor console."));
        }

        if (bDryRun)
        {
            TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
            R->SetBoolField(TEXT("dry_run"), true);
            R->SetBoolField(TEXT("logged_in"), true);
            R->SetStringField(TEXT("dest_dir"), A.DestDir);
            R->SetStringField(TEXT("artifact_id"), A.ArtifactId);
            R->SetStringField(TEXT("would"),
                TEXT("request the signed manifest for this artifact from Fab, then install the pack with Fab's own downloader into dest_dir (empty)"));
            return R;
        }

        FSession Session;
        if (TSharedPtr<FJsonObject> Err = RequireSession(Session))
        {
            return Err;
        }
        FJob& Job = NewJob(TEXT("download"));
        Job.Phase = TEXT("manifest");
        const FString JobId = Job.Id;
        TSharedPtr<FJsonObject> T = Ticket(Job);
        T->SetStringField(TEXT("dest_dir"), A.DestDir);

        TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Request = MakeManifestRequest(Session, A.ArtifactId, A.AssetId, A.Namespace);
        ScrubString(Session.Token);
        Request->OnProcessRequestComplete().BindLambda([JobId, A](FHttpRequestPtr, FHttpResponsePtr Response, bool bConnected)
        {
            if (!bConnected || !Response.IsValid() || Response->GetResponseCode() != 200)
            {
                FailJob(JobId, DescribeHttpFailure(TEXT("Fab manifest request"), Response, bConnected), CodeInternal);
                return;
            }
            FManifestInfo Info = ParseManifestResponse(Response->GetContentAsString(), A.ArtifactId);
            if (!Info.bOk)
            {
                FailJob(JobId, Info.Error, CodeInternal);
                return;
            }
            if (FJob* J = FindJob(JobId))
            {
                J->Phase = FString::Printf(TEXT("manifest from %s"), *HostOf(Info.ManifestUrl));
            }
            StartInstall(JobId, A, MoveTemp(Info));
        });
        Request->ProcessRequest();
        return T;
    }

    TSharedPtr<FJsonObject> HandleRemoteJobStatus(const TSharedPtr<FJsonObject>& Params)
    {
        FString Id;
        if (Params.IsValid())
        {
            Params->TryGetStringField(TEXT("job_id"), Id);
        }
        const FJob* Job = FindJob(Id.TrimStartAndEnd());
        if (!Job)
        {
            return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("No fab job '%s' in this editor session"), *Id),
                EMCPErrorCode::AssetNotFound, TEXT("Jobs live in the editor process; a restarted editor has none."));
        }
        TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
        R->SetStringField(TEXT("job_id"), Job->Id);
        R->SetStringField(TEXT("kind"), Job->Kind);
        R->SetStringField(TEXT("state"), Job->State == EJobState::Running ? TEXT("running") : Job->State == EJobState::Done ? TEXT("done") : TEXT("failed"));
        R->SetStringField(TEXT("phase"), Job->Phase);
        R->SetNumberField(TEXT("percent"), Job->Percent);
        R->SetNumberField(TEXT("completed_bytes"), static_cast<double>(Job->CompletedBytes));
        R->SetNumberField(TEXT("total_bytes"), static_cast<double>(Job->TotalBytes));
        const double End = Job->FinishedAt > 0.0 ? Job->FinishedAt : FPlatformTime::Seconds();
        R->SetNumberField(TEXT("elapsed_seconds"), FMath::RoundToDouble(End - Job->StartedAt));
        if (Job->Result.IsValid())
        {
            R->SetObjectField(TEXT("result"), Job->Result);
        }
        if (Job->State == EJobState::Failed)
        {
            R->SetStringField(TEXT("error"), Job->Error);
            R->SetStringField(TEXT("error_code"), Job->ErrorCode);
        }
        return R;
    }
}
