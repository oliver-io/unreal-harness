#pragma once

#include "CoreMinimal.h"
#include "Json.h"
#include "Commands/MCPCommonUtils.h"

class UWorld;

/**
 * Runs editor Python (a file on disk or inline source) and returns what it
 * printed and whether it raised — the one implementation behind both
 * `editor_python_run` and the `py …` form of `editor_console_exec`.
 *
 * Why a wrapper at all: the engine's Python plugin routes `sys.stdout` /
 * `sys.stderr` to its own log category, so a bare `GEngine->Exec("py …")`
 * hands the caller nothing. The runner executes a small wrapper script that
 * swaps the streams, exec()s the target file, catches any exception, and writes
 * {ok, stdout, stderr, exception} to a result file the C++ side reads back.
 */
namespace MCPPythonRunner
{
    struct FRequest
    {
        /** Inline Python source. Exactly one of Source / File is set. */
        FString Source;
        /** Path of a .py file (absolute, or relative to the project directory). */
        FString File;
        /** Extra `sys.argv` entries (argv[0] is always the script path). */
        TArray<FString> Args;
        /**
         * Name of a persistent namespace. Empty (the default) = the script gets
         * fresh globals that are discarded afterwards. Non-empty = the globals dict
         * of that name is reused across calls for the life of the editor process.
         */
        FString Session;
        /** With Session: empty that namespace before running. */
        bool bResetSession = false;
    };

    struct FOutcome
    {
        /** False when Python never ran (file missing, plugin disabled, …) — see FailMessage. */
        bool bRan = false;
        EMCPErrorCode FailCode = EMCPErrorCode::Internal;
        FString FailMessage;
        FString FailHint;

        /** "file" | "source" */
        FString Mode;
        /** The script that was executed (the caller's file, or the temp file holding Source). */
        FString ScriptPath;

        /** True when the script ran to completion without raising. */
        bool bOk = false;
        FString Stdout;
        FString Stderr;
        /** Top-level names in the session namespace after the run (empty without a session). */
        TArray<FString> SessionNames;
        /** Set when !bOk. */
        FString ExceptionType;
        FString ExceptionMessage;
        FString Traceback;
    };

    /**
     * Split the text that follows the `py` console verb the way the engine's own
     * `py` command does: `py <file.py> [args…]` runs a file, anything else is
     * literal code. Returns true and fills OutFile / OutArgs for the file form.
     *
     * bOutMissingFile is set when the text is unmistakably a file reference (a
     * QUOTED token ending in `.py`) that does not exist — the caller must report
     * that instead of executing the quoted path as a Python string expression,
     * which is a silent no-op.
     */
    bool ParsePyFileCommand(const FString& AfterPy, FString& OutFile, TArray<FString>& OutArgs, bool& bOutMissingFile);

    /** Resolve a caller-supplied script path: absolute as-is, relative against the project dir. */
    FString ResolveScriptPath(const FString& File);

    /** Run on the game thread. World is the exec context (PIE world when playing, else the editor world). */
    FOutcome Run(UWorld* World, const FRequest& Request);

    /** `editor_python_run` handler. */
    TSharedPtr<FJsonObject> HandleRunPython(const TSharedPtr<FJsonObject>& Params);
}
