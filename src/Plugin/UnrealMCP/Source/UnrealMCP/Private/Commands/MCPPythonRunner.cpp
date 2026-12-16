#include "Commands/MCPPythonRunner.h"

#include "Dom/JsonObject.h"
#include "Dom/JsonValue.h"
#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/World.h"
#include "HAL/FileManager.h"
#include "Misc/FileHelper.h"
#include "Misc/Parse.h"
#include "Misc/Paths.h"
#include "Misc/StringOutputDevice.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"

namespace
{
    /** A filesystem path as the body of a single-quoted Python string literal. */
    FString ToPythonPathLiteral(const FString& Path)
    {
        // Forward slashes are valid on every platform and need no escaping; only a
        // quote in a directory name could still terminate the literal.
        return Path.Replace(TEXT("\\"), TEXT("/")).Replace(TEXT("'"), TEXT("\\'"));
    }

    /**
     * The wrapper script. It reads a JOB file (script path, argv, result path) so
     * no caller-supplied text is ever spliced into Python source — only the job
     * file's own path is, and the runner generates that.
     */
    FString BuildWrapperSource(const FString& JobPath)
    {
        static const TCHAR* Lines[] = {
            TEXT("import sys as _mcp_sys, io as _mcp_io, json as _mcp_json, traceback as _mcp_tb"),
            TEXT("with open('%JOB%', 'r', encoding='utf-8') as _mcp_f:"),
            TEXT("    _mcp_job = _mcp_json.load(_mcp_f)"),
            TEXT("_mcp_res = {'ok': True, 'stdout': '', 'stderr': '', 'exception': None}"),
            TEXT("_mcp_out = _mcp_io.StringIO()"),
            TEXT("_mcp_err = _mcp_io.StringIO()"),
            TEXT("_mcp_saved = (_mcp_sys.stdout, _mcp_sys.stderr, list(getattr(_mcp_sys, 'argv', [])))"),
            TEXT("_mcp_sys.stdout = _mcp_out"),
            TEXT("_mcp_sys.stderr = _mcp_err"),
            TEXT("_mcp_sys.argv = [_mcp_job['script']] + list(_mcp_job['argv'])"),
            // The script's globals. Fresh for every call by default, so nothing one
            // call defines leaks into the next. A named session instead reuses one
            // dict kept on the `sys` module (which lives as long as the editor's
            // interpreter): variables, imports and functions persist across calls
            // that pass the same name.
            TEXT("_mcp_session = _mcp_job.get('session') or None"),
            TEXT("if _mcp_session:"),
            TEXT("    _mcp_store = _mcp_sys.__dict__.setdefault('_mcp_python_sessions', {})"),
            TEXT("    if _mcp_job.get('reset_session'):"),
            TEXT("        _mcp_store.pop(_mcp_session, None)"),
            TEXT("    _mcp_globals = _mcp_store.setdefault(_mcp_session, {})"),
            TEXT("else:"),
            TEXT("    _mcp_globals = {}"),
            TEXT("_mcp_globals['__name__'] = '__main__'"),
            TEXT("_mcp_globals['__file__'] = _mcp_job['script']"),
            // `unreal` is pre-imported into those globals: a bare exec() namespace
            // has no names at all, so a script that used `unreal.…` without an import
            // line used to die with NameError. An explicit `import unreal` still works.
            //
            // Two helpers are pre-defined next to it, because editor Python has no
            // name for the world the running GAME lives in (EditorLevelLibrary and
            // UnrealEditorSubsystem.get_editor_world() are the editor world) and no
            // reflected call that spawns into a given world:
            //   mcp_pie_world()                       -> the authoritative PIE world, or None
            //   mcp_pie_spawn_actor(cls, loc, rot)    -> actor spawned into that world
            // A third, mcp_widget_rect(widget), and a fourth, mcp_rename(obj, name), are
            // described below. All four forward to UMCPPythonLibrary (MCPPythonLibrary.h). They are
            // (re)defined on every run — also in a named session — so they always
            // reflect the CURRENT PIE session, never a world captured earlier.
            TEXT("def _mcp_make_helpers(_u):"),
            TEXT("    def mcp_pie_world():"),
            TEXT("        '''The authoritative Play-In-Editor game world (standalone, or the listen/dedicated server world), or None when PIE is not running. unreal.EditorLevelLibrary and get_editor_world() return the EDITOR world instead.'''"),
            TEXT("        return _u.MCPPythonLibrary.get_pie_world()"),
            TEXT("    def mcp_pie_spawn_actor(actor_class, location=None, rotation=None):"),
            TEXT("        '''Spawn actor_class into the authoritative PIE world at location (unreal.Vector) / rotation (unreal.Rotator) and return the actor. Raises RuntimeError when PIE is not running or the spawn fails.'''"),
            TEXT("        if _u.MCPPythonLibrary.get_pie_world() is None:"),
            TEXT("            raise RuntimeError('mcp_pie_spawn_actor: PIE is not running (no authoritative PIE world)')"),
            TEXT("        _a = _u.MCPPythonLibrary.spawn_actor_in_pie_world(actor_class, location if location is not None else _u.Vector(0.0, 0.0, 0.0), rotation if rotation is not None else _u.Rotator(0.0, 0.0, 0.0))"),
            TEXT("        if _a is None:"),
            TEXT("            raise RuntimeError('mcp_pie_spawn_actor: the PIE world refused to spawn %r (abstract class, or the spawn failed)' % (actor_class,))"),
            TEXT("        return _a"),
            // mcp_widget_rect(widget) -> dict: where a UMG widget was last laid out, read in
            // C++ (UMCPPythonLibrary::GetWidgetGeometry, GAP-115). Scripts used to read
            // widget.get_cached_geometry() through unreal.SlateLibrary and got zero rects for
            // on-screen widgets; on this path no FGeometry crosses into Python.
            TEXT("    def mcp_widget_rect(widget):"),
            TEXT("        '''Where a UMG widget was last laid out, read in C++. Returns a dict: laid_out, has_slate_widget, local_size (w, h), desired_size (w, h), screen {x, y, w, h} in desktop pixels, has_pie_viewport, viewport {x, y, w, h} and viewport_center (x, y) in PIE game-viewport pixels (what pie_send_mouse takes), center_in_viewport, note (why a field is empty). Use this instead of widget.get_cached_geometry() + unreal.SlateLibrary.'''"),
            TEXT("        _g = _u.MCPPythonLibrary.get_widget_geometry(widget)"),
            TEXT("        def _rect(p, s):"),
            TEXT("            return {'x': p.x, 'y': p.y, 'w': s.x, 'h': s.y}"),
            TEXT("        return {'laid_out': _g.laid_out, 'has_slate_widget': _g.has_slate_widget, 'local_size': (_g.local_size.x, _g.local_size.y), 'desired_size': (_g.desired_size.x, _g.desired_size.y), 'screen': _rect(_g.screen_position, _g.screen_size), 'has_pie_viewport': _g.has_pie_viewport, 'viewport': _rect(_g.viewport_position, _g.viewport_size), 'viewport_center': (_g.viewport_center.x, _g.viewport_center.y), 'center_in_viewport': _g.center_in_viewport, 'note': _g.note}"),
            // mcp_rename(obj, new_name) -> obj: Python's obj.rename(new_name) without the
            // crash (UMCPPythonLibrary::RenameObjectChecked, GAP-133). A name still held by a
            // deleted actor (in memory until garbage collection) is a FATAL engine error for
            // obj.rename(); this raises RuntimeError with the reason instead.
            TEXT("    def mcp_rename(obj, new_name):"),
            TEXT("        '''Rename obj to new_name inside its current outer and return obj. Use this instead of obj.rename(new_name): when the name is already taken in the outer -- also by a DELETED actor that is still in memory -- obj.rename() stops the editor with a fatal error, while this raises RuntimeError and changes nothing. Same outer only; for assets use asset_rename.'''"),
            TEXT("        _e = _u.MCPPythonLibrary.rename_object_checked(obj, str(new_name))"),
            TEXT("        if _e:"),
            TEXT("            raise RuntimeError('mcp_rename: ' + _e)"),
            TEXT("        return obj"),
            TEXT("    return mcp_pie_world, mcp_pie_spawn_actor, mcp_widget_rect, mcp_rename"),
            // GAP-138 - the object the engine hands out for `unreal.<Class>.<static function>`
            // (type "builtin_function_or_method_with_closure", engine PyMethodWithClosure.cpp) is
            // 40 bytes long, but its type is given PyCFunction_Type as base (line 483 there, "a
            // hack so that the doc gen code will think this is a built-in function") and so
            // inherits that type's weak-reference list offset: 40, the first byte AFTER the
            // object. Python's cyclic collector reads that slot for every collected object whose
            // type supports weak references (gcmodule.c handle_weakrefs). A script that keeps
            // such an object in a name (`read = unreal.SomeLibrary.some_function`) puts it into
            // this wrapper's reference cycle (function -> globals -> function); some call later
            // the collector takes the cycle, reads whatever lies behind the object as a list of
            // weak references and clears them: the editor dies inside python311.dll.
            // The guard, once per interpreter: when the type claims a weak-reference slot that
            // is not inside its instances, the claim is withdrawn (offset 0 = no weak
            // references - none can ever have been made safely). It acts ONLY on the defect in
            // the shape it was measured in: the type of that name, claiming exactly the offset
            // the built-in function type has (the inherited claim), outside its own size; and
            // the field is found by its index in the type object and written only after that
            // index reads back __basicsize__ and __weakrefoffset__ correctly for this type AND
            // four reference types. Anything else - another engine or Python version, another
            // layout - changes nothing. The outcome is kept in sys._mcp_method_type_guard
            // ('not needed' | 'fixed' | 'left alone: ...' | 'failed: ...') and, unless it is
            // 'not needed', written to the log once.
            TEXT("def _mcp_guard_method_type(_u):"),
            TEXT("    _st = _mcp_sys.__dict__.get('_mcp_method_type_guard')"),
            TEXT("    if _st is not None:"),
            TEXT("        return _st"),
            TEXT("    _st = 'not needed'"),
            TEXT("    try:"),
            TEXT("        import ctypes as _c, types as _t"),
            TEXT("        _T = type(_u.SystemLibrary.get_engine_version)"),
            TEXT("        _p = _c.sizeof(_c.c_void_p)"),
            TEXT("        if _T.__weakrefoffset__ > 0 and _T.__weakrefoffset__ + _p > _T.__basicsize__:"),
            TEXT("            def _rd(_o, _k):"),
            TEXT("                return _c.c_ssize_t.from_address(id(_o) + _k * _p).value"),
            TEXT("            if _T.__name__ != 'builtin_function_or_method_with_closure' or _T.__weakrefoffset__ != _t.BuiltinFunctionType.__weakrefoffset__:"),
            TEXT("                _st = 'left alone: %s (size %d) claims a weak-reference slot at %d, outside itself, but not in the shape this guard knows' % (_T.__name__, _T.__basicsize__, _T.__weakrefoffset__)"),
            TEXT("            elif not all(_rd(_r, 4) == _r.__basicsize__ and _rd(_r, 26) == _r.__weakrefoffset__ for _r in (_T, _t.FunctionType, _t.BuiltinFunctionType, type, dict)):"),
            TEXT("                _st = 'left alone: the type object layout of this Python is not the one this guard knows'"),
            TEXT("            else:"),
            TEXT("                _c.c_ssize_t.from_address(id(_T) + 26 * _p).value = 0"),
            TEXT("                _st = 'fixed' if _T.__weakrefoffset__ == 0 else 'failed: the write had no effect'"),
            TEXT("    except Exception as _x:"),
            TEXT("        _st = 'failed: %r' % (_x,)"),
            TEXT("    _mcp_sys.__dict__['_mcp_method_type_guard'] = _st"),
            TEXT("    if _st != 'not needed':"),
            TEXT("        try:"),
            TEXT("            (_u.log if _st == 'fixed' else _u.log_warning)('MCP python runner (GAP-138): weak-reference claim of the engine type for functions of unreal classes: ' + _st)"),
            TEXT("        except Exception:"),
            TEXT("            pass"),
            TEXT("    return _st"),
            TEXT("try:"),
            TEXT("    import unreal as _mcp_unreal"),
            TEXT("    _mcp_guard_method_type(_mcp_unreal)"),
            TEXT("    _mcp_globals.setdefault('unreal', _mcp_unreal)"),
            TEXT("    _mcp_globals['mcp_pie_world'], _mcp_globals['mcp_pie_spawn_actor'], _mcp_globals['mcp_widget_rect'], _mcp_globals['mcp_rename'] = _mcp_make_helpers(_mcp_unreal)"),
            TEXT("except ImportError:"),
            TEXT("    pass"),
            TEXT("try:"),
            TEXT("    with open(_mcp_job['script'], 'r', encoding='utf-8-sig') as _mcp_f:"),
            TEXT("        _mcp_src = _mcp_f.read()"),
            TEXT("    exec(compile(_mcp_src, _mcp_job['script'], 'exec'), _mcp_globals)"),
            TEXT("except SystemExit as _mcp_x:"),
            TEXT("    if _mcp_x.code not in (None, 0):"),
            TEXT("        _mcp_res['ok'] = False"),
            TEXT("        _mcp_res['exception'] = {'type': 'SystemExit', 'message': str(_mcp_x.code), 'traceback': ''}"),
            TEXT("except BaseException as _mcp_x:"),
            TEXT("    _mcp_res['ok'] = False"),
            TEXT("    _mcp_res['exception'] = {'type': type(_mcp_x).__name__, 'message': str(_mcp_x), 'traceback': _mcp_tb.format_exc()}"),
            TEXT("finally:"),
            TEXT("    _mcp_sys.stdout = _mcp_saved[0]"),
            TEXT("    _mcp_sys.stderr = _mcp_saved[1]"),
            TEXT("    _mcp_sys.argv = _mcp_saved[2]"),
            TEXT("    _mcp_res['stdout'] = _mcp_out.getvalue()"),
            TEXT("    _mcp_res['stderr'] = _mcp_err.getvalue()"),
            TEXT("    _mcp_res['session'] = _mcp_session"),
            TEXT("    _mcp_res['session_names'] = sorted(k for k in _mcp_globals if not k.startswith('__')) if _mcp_session else []"),
            // json.dump defaults to ensure_ascii=True: the result file is pure ASCII
            // (non-ASCII output arrives as \uXXXX escapes), so reading it back never
            // depends on an encoding guess.
            TEXT("    with open(_mcp_job['result'], 'w', encoding='utf-8') as _mcp_f:"),
            TEXT("        _mcp_json.dump(_mcp_res, _mcp_f)"),
        };

        FString Source;
        for (const TCHAR* Line : Lines)
        {
            Source += Line;
            Source += TEXT("\n");
        }
        return Source.Replace(TEXT("%JOB%"), *ToPythonPathLiteral(JobPath));
    }

    UWorld* ResolveExecWorld()
    {
        if (GEditor && GEditor->IsPlaySessionInProgress() && GEngine)
        {
            for (const FWorldContext& Context : GEngine->GetWorldContexts())
            {
                if (Context.WorldType == EWorldType::PIE && Context.World())
                {
                    return Context.World();
                }
            }
        }
        return GEditor ? GEditor->GetEditorWorldContext().World() : nullptr;
    }

    bool SaveUtf8(const FString& Text, const FString& Path)
    {
        return FFileHelper::SaveStringToFile(Text, *Path, FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
    }
}

namespace MCPPythonRunner
{
    FString ResolveScriptPath(const FString& File)
    {
        FString Path = File.TrimStartAndEnd();
        FPaths::NormalizeFilename(Path);
        if (FPaths::IsRelative(Path))
        {
            Path = FPaths::Combine(FPaths::ProjectDir(), Path);
        }
        return FPaths::ConvertRelativePathToFull(Path);
    }

    bool ParsePyFileCommand(const FString& AfterPy, FString& OutFile, TArray<FString>& OutArgs, bool& bOutMissingFile)
    {
        bOutMissingFile = false;
        OutFile.Reset();
        OutArgs.Reset();

        const FString Text = AfterPy.TrimStartAndEnd();
        if (Text.IsEmpty() || Text.Contains(TEXT("\n")) || Text.Contains(TEXT("\r")))
        {
            return false; // multi-line is always literal code
        }

        const bool bQuoted = Text.StartsWith(TEXT("\""));
        const TCHAR* Cursor = *Text;
        FString First;
        // bUseEscape=false: a Windows path's backslashes are path separators, not escapes.
        if (!FParse::Token(Cursor, First, /*bUseEscape=*/false) || !First.EndsWith(TEXT(".py"), ESearchCase::IgnoreCase))
        {
            return false;
        }

        const FString Resolved = ResolveScriptPath(First);
        if (!IFileManager::Get().FileExists(*Resolved))
        {
            // `py "…/x.py"` can only mean a file. Unquoted `foo.py` is also a legal
            // Python expression (attribute access), so only the quoted form is
            // reported as a missing file; the unquoted one stays literal code.
            if (bQuoted)
            {
                OutFile = Resolved;
                bOutMissingFile = true;
            }
            return false;
        }

        OutFile = Resolved;
        FString Arg;
        while (FParse::Token(Cursor, Arg, /*bUseEscape=*/false))
        {
            OutArgs.Add(Arg);
        }
        return true;
    }

    FOutcome Run(UWorld* World, const FRequest& Request)
    {
        FOutcome Out;

        const bool bHasFile = !Request.File.IsEmpty();
        const bool bHasSource = !Request.Source.IsEmpty();
        if (bHasFile == bHasSource)
        {
            Out.FailCode = EMCPErrorCode::InvalidArgument;
            Out.FailMessage = TEXT("Pass exactly one of `file` or `source`");
            Out.FailHint = TEXT("`file` is the path of a .py file (absolute, or relative to the project directory); `source` is inline Python.");
            return Out;
        }
        if (!World || !GEngine)
        {
            Out.FailCode = EMCPErrorCode::Internal;
            Out.FailMessage = TEXT("No world available to execute Python against");
            Out.FailHint = TEXT("The editor is mid-startup or shutting down. Retry once it has finished loading.");
            return Out;
        }

        const FString TempBase = FPaths::ConvertRelativePathToFull(
            FPaths::CreateTempFilename(*FPaths::ProjectSavedDir(), TEXT("MCP_py_"), TEXT("")));
        const FString WrapperPath = TempBase + TEXT(".py");
        const FString JobPath     = TempBase + TEXT(".job.json");
        const FString ResultPath  = TempBase + TEXT(".result.json");
        FString TempSourcePath;

        if (bHasFile)
        {
            Out.Mode = TEXT("file");
            Out.ScriptPath = ResolveScriptPath(Request.File);
            if (!IFileManager::Get().FileExists(*Out.ScriptPath))
            {
                Out.FailCode = EMCPErrorCode::InvalidPath;
                Out.FailMessage = FString::Printf(TEXT("Python file not found: %s"), *Out.ScriptPath);
                Out.FailHint = TEXT("`file` must be an existing .py file readable by the editor process — an absolute filesystem path, or one relative to the project directory (the folder holding the .uproject). Content paths (/Game/…) are not filesystem paths.");
                return Out;
            }
        }
        else
        {
            Out.Mode = TEXT("source");
            TempSourcePath = TempBase + TEXT(".source.py");
            Out.ScriptPath = TempSourcePath;
            if (!SaveUtf8(Request.Source, TempSourcePath))
            {
                Out.FailCode = EMCPErrorCode::Internal;
                Out.FailMessage = FString::Printf(TEXT("Could not write the temporary script: %s"), *TempSourcePath);
                Out.FailHint = TEXT("The project's Saved/ directory is not writable by the editor process.");
                return Out;
            }
        }

        // Job file: everything caller-supplied travels as JSON data, never as code.
        {
            TSharedRef<FJsonObject> Job = MakeShared<FJsonObject>();
            Job->SetStringField(TEXT("script"), Out.ScriptPath.Replace(TEXT("\\"), TEXT("/")));
            Job->SetStringField(TEXT("result"), ResultPath.Replace(TEXT("\\"), TEXT("/")));
            TArray<TSharedPtr<FJsonValue>> Argv;
            for (const FString& Arg : Request.Args)
            {
                Argv.Add(MakeShared<FJsonValueString>(Arg));
            }
            Job->SetArrayField(TEXT("argv"), Argv);
            if (!Request.Session.IsEmpty())
            {
                Job->SetStringField(TEXT("session"), Request.Session);
                Job->SetBoolField(TEXT("reset_session"), Request.bResetSession);
            }

            FString JobText;
            const TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&JobText);
            FJsonSerializer::Serialize(Job, Writer);

            if (!SaveUtf8(JobText, JobPath) || !SaveUtf8(BuildWrapperSource(JobPath), WrapperPath))
            {
                IFileManager::Get().Delete(*JobPath, false, true, true);
                IFileManager::Get().Delete(*WrapperPath, false, true, true);
                if (!TempSourcePath.IsEmpty()) { IFileManager::Get().Delete(*TempSourcePath, false, true, true); }
                Out.FailCode = EMCPErrorCode::Internal;
                Out.FailMessage = TEXT("Could not write the Python wrapper files");
                Out.FailHint = TEXT("The project's Saved/ directory is not writable by the editor process.");
                return Out;
            }
        }

        // The engine's `py <file>` console command runs the file synchronously.
        FStringOutputDevice ExecOutput;
        const FString ExecCommand = FString::Printf(TEXT("py \"%s\""), *WrapperPath);
        GEngine->Exec(World, *ExecCommand, ExecOutput);

        FString ResultText;
        const bool bHaveResult = IFileManager::Get().FileExists(*ResultPath) &&
            FFileHelper::LoadFileToString(ResultText, *ResultPath);

        IFileManager::Get().Delete(*ResultPath, false, true, true);
        IFileManager::Get().Delete(*JobPath, false, true, true);
        IFileManager::Get().Delete(*WrapperPath, false, true, true);
        if (!TempSourcePath.IsEmpty())
        {
            IFileManager::Get().Delete(*TempSourcePath, false, true, true);
        }

        TSharedPtr<FJsonObject> ResultObj;
        if (bHaveResult)
        {
            const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(ResultText);
            FJsonSerializer::Deserialize(Reader, ResultObj);
        }
        if (!ResultObj.IsValid())
        {
            // The wrapper always writes its result file, even when the script raises.
            // No file means the `py` command itself never executed our wrapper.
            Out.FailCode = EMCPErrorCode::FeatureDisabled;
            Out.FailMessage = TEXT("Python did not run: the editor's `py` console command produced no result");
            Out.FailHint = FString::Printf(
                TEXT("Enable the Python Editor Script Plugin (PythonScriptPlugin) for the project and restart the editor. Console output: %s"),
                ExecOutput.IsEmpty() ? TEXT("<none>") : *ExecOutput);
            return Out;
        }

        Out.bRan = true;
        ResultObj->TryGetBoolField(TEXT("ok"), Out.bOk);
        ResultObj->TryGetStringField(TEXT("stdout"), Out.Stdout);
        ResultObj->TryGetStringField(TEXT("stderr"), Out.Stderr);
        const TArray<TSharedPtr<FJsonValue>>* SessionNames = nullptr;
        if (ResultObj->TryGetArrayField(TEXT("session_names"), SessionNames) && SessionNames)
        {
            for (const TSharedPtr<FJsonValue>& Name : *SessionNames)
            {
                FString NameStr;
                if (Name.IsValid() && Name->TryGetString(NameStr))
                {
                    Out.SessionNames.Add(NameStr);
                }
            }
        }
        const TSharedPtr<FJsonObject>* Exception = nullptr;
        if (ResultObj->TryGetObjectField(TEXT("exception"), Exception) && Exception && Exception->IsValid())
        {
            (*Exception)->TryGetStringField(TEXT("type"), Out.ExceptionType);
            (*Exception)->TryGetStringField(TEXT("message"), Out.ExceptionMessage);
            (*Exception)->TryGetStringField(TEXT("traceback"), Out.Traceback);
        }
        return Out;
    }

    TSharedPtr<FJsonObject> HandleRunPython(const TSharedPtr<FJsonObject>& Params)
    {
        if (!Params.IsValid())
        {
            return FMCPCommonUtils::CreateErrorResponse(
                TEXT("Missing params"), EMCPErrorCode::InvalidArgument,
                TEXT("Pass { file: \"path/to/script.py\" } or { source: \"print('hi')\" }."));
        }

        FRequest Request;
        Params->TryGetStringField(TEXT("file"), Request.File);
        Params->TryGetStringField(TEXT("source"), Request.Source);
        Params->TryGetStringField(TEXT("session"), Request.Session);
        Params->TryGetBoolField(TEXT("reset_session"), Request.bResetSession);
        // The name travels to Python as JSON data (never spliced into source), but
        // keep it a plain identifier-like token so it is safe to log and to key on.
        for (const TCHAR Ch : Request.Session)
        {
            if (!(FChar::IsAlnum(Ch) || Ch == TEXT('_') || Ch == TEXT('.') || Ch == TEXT('-')) || Request.Session.Len() > 64)
            {
                return FMCPCommonUtils::CreateErrorResponse(
                    FString::Printf(TEXT("Invalid session name: %s"), *Request.Session),
                    EMCPErrorCode::InvalidArgument,
                    TEXT("`session` is 1-64 characters: letters, digits, '_', '.', '-'. Omit it for an isolated namespace."));
            }
        }
        const TArray<TSharedPtr<FJsonValue>>* ArgsArray = nullptr;
        if (Params->TryGetArrayField(TEXT("args"), ArgsArray) && ArgsArray)
        {
            for (const TSharedPtr<FJsonValue>& Arg : *ArgsArray)
            {
                FString ArgStr;
                if (Arg.IsValid() && Arg->TryGetString(ArgStr))
                {
                    Request.Args.Add(ArgStr);
                }
            }
        }

        const FOutcome Outcome = Run(ResolveExecWorld(), Request);
        if (!Outcome.bRan)
        {
            return FMCPCommonUtils::CreateErrorResponse(Outcome.FailMessage, Outcome.FailCode, Outcome.FailHint);
        }

        // A script that raised is an ERROR envelope (never a quiet success), but it
        // still carries everything the script printed: the bridge forwards this
        // whole object as the envelope's `result`.
        TSharedPtr<FJsonObject> Result = Outcome.bOk
            ? MakeShared<FJsonObject>()
            : FMCPCommonUtils::CreateErrorResponse(
                FString::Printf(TEXT("Python raised %s: %s"), *Outcome.ExceptionType, *Outcome.ExceptionMessage),
                EMCPErrorCode::Internal,
                TEXT("The script ran and raised. result.exception.traceback has the full traceback; result.stdout / result.stderr hold what it printed before failing. Fix the script and re-run — nothing is retried automatically."));

        Result->SetBoolField(TEXT("ok"), Outcome.bOk);
        Result->SetStringField(TEXT("mode"), Outcome.Mode);
        if (Outcome.Mode == TEXT("file"))
        {
            Result->SetStringField(TEXT("file"), Outcome.ScriptPath);
        }
        Result->SetStringField(TEXT("stdout"), Outcome.Stdout);
        Result->SetStringField(TEXT("stderr"), Outcome.Stderr);
        if (Request.Session.IsEmpty())
        {
            Result->SetField(TEXT("session"), MakeShared<FJsonValueNull>());
        }
        else
        {
            // What the named namespace holds after this run (top-level names).
            Result->SetStringField(TEXT("session"), Request.Session);
            TArray<TSharedPtr<FJsonValue>> Names;
            for (const FString& Name : Outcome.SessionNames)
            {
                Names.Add(MakeShared<FJsonValueString>(Name));
            }
            Result->SetArrayField(TEXT("session_names"), Names);
        }
        if (Outcome.bOk)
        {
            Result->SetField(TEXT("exception"), MakeShared<FJsonValueNull>());
        }
        else
        {
            TSharedPtr<FJsonObject> Exception = MakeShared<FJsonObject>();
            Exception->SetStringField(TEXT("type"), Outcome.ExceptionType);
            Exception->SetStringField(TEXT("message"), Outcome.ExceptionMessage);
            Exception->SetStringField(TEXT("traceback"), Outcome.Traceback);
            Result->SetObjectField(TEXT("exception"), Exception);
        }
        return Result;
    }
}
