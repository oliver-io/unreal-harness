#pragma once

// pie_start window size (GAP-131): window_width / window_height for ONE session's PIE window.
// Used by MCPAutomationCommands.cpp (HandleStartPIE) and MCPUnattended.cpp (the harness's own
// non-activating window); engine facts at the top of MCPPieWindowSize.cpp.
//
// How: the size is set on the session's transient copy of the Play settings (the same copy
// MCPPieNetMode makes), never on the CDO. But the ENGINE writes the session's window size and
// position back into the Play settings CDO and saves it when PIE ends (EndPlayMap), so a
// sized session would leak into every later PIE. The persistent fields the engine writes are
// therefore snapshotted before the request and put back (and saved) once the session is over.

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

class ULevelEditorPlaySettings;

namespace MCPPieWindowSize
{
	/** Accepted side length in pixels — the same range as pie_capture_from_pose width/height. */
	constexpr int32 MinSide = 64;
	constexpr int32 MaxSide = 8192;

	/** What the caller asked for. Unset = no override: the Play settings' new-window size, exactly as before. */
	struct FRequest
	{
		TOptional<FIntPoint> Size;

		bool IsSet() const { return Size.IsSet(); }
	};

	/**
	 * Parse window_width / window_height from pie_start params. Both or neither; integers from
	 * MinSide to MaxSide; refused together with in_viewport (level-viewport PIE has no window
	 * of its own). Returns null on success; otherwise the invalid_argument error response to
	 * return (nothing started).
	 */
	TSharedPtr<FJsonObject> Parse(const TSharedPtr<FJsonObject>& Params, bool bInViewport, FRequest& Out);

	/**
	 * Game thread, immediately before RequestPlaySession. First puts back the snapshot of an
	 * earlier sized request that never reached its end (RestoreIfIdle). Without a request,
	 * returns SessionSettings unchanged (null = the engine copies the CDO, as always).
	 * Otherwise returns the session copy (SessionSettings, or a fresh transient duplicate of
	 * the CDO when it is null) with NewWindowWidth / NewWindowHeight set, and arms the restore
	 * of the persistent window fields for when the session ends or is cancelled.
	 */
	ULevelEditorPlaySettings* ApplyToSessionSettings(ULevelEditorPlaySettings* SessionSettings, const FRequest& Request);

	/** Game thread. Put back the pending snapshot (and save) when no PIE session is in progress or queued. */
	void RestoreIfIdle();

	/** Game thread. pie_start result: window_size {width, height}, window_size_source, window_size_note. */
	void AppendStartResult(const TSharedPtr<FJsonObject>& Result, const FRequest& Request, bool bInViewport);

	/** Unbind the PIE-end delegates (module shutdown). Does not touch the settings. */
	void Shutdown();
}
