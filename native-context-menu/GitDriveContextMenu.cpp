// GitDriveContextMenu.dll — Windows 11 modern context-menu verb (IExplorerCommand).
//
// Registered per-user (HKCU\Software\Classes\CLSID\<clsid> + ContextMenuHandlers
// + Shell Extensions\Approved) by GitDrive's Explorer-integration toggle, so it
// also works for unpackaged installs and shows up in the modern Win11 menu
// (not buried under "Show more options" like classic verbs).
//
// Build: native-context-menu/build.ps1  (uses VS2022+ cl.exe, no ATL required)

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>        // ShellExecuteW
#include <shobjidl_core.h>   // IExplorerCommand, IInitializeCommand, IShellItemArray
#include <shobjidl.h>        // IShellItem
#include <ocidl.h>           // IObjectWithSite
#include <wrl/client.h>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

static const GUID CLSID_GitDriveVerb = {0x7A3F9C21, 0x5B4E, 0x4D6A, {0x9E, 0x02, 0x1F, 0x5C, 0x8A, 0x3B, 0x7D, 0x4E}};
static const GUID IID_GitDriveVerb = {0xB8E1C4D2, 0x3F5A, 0x4E8B, {0x9C, 0x1D, 0x2A, 0x6F, 0x4D, 0x8E, 0x5B, 0x07}};

static LONG g_dllRef = 0;
static HMODULE g_hModule = nullptr;

class ExplorerVerb final : public IExplorerCommand, public IInitializeCommand, public IObjectWithSite {
public:
    ExplorerVerb() { InterlockedIncrement(&g_dllRef); }
    ~ExplorerVerb() { InterlockedDecrement(&g_dllRef); }

    // IUnknown
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        *ppv = nullptr;
        if (riid == IID_IUnknown || riid == IID_IExplorerCommand) {
            *ppv = static_cast<IExplorerCommand*>(this);
        } else if (riid == IID_IInitializeCommand) {
            *ppv = static_cast<IInitializeCommand*>(this);
        } else if (riid == IID_IObjectWithSite) {
            *ppv = static_cast<IObjectWithSite*>(this);
        } else {
            return E_NOINTERFACE;
        }
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = InterlockedDecrement(&_ref);
        if (r == 0) delete this;
        return r;
    }

    // IExplorerCommand
    HRESULT STDMETHODCALLTYPE GetTitle(IShellItemArray*, LPWSTR* title) override {
        if (!title) return E_POINTER;
        std::wstring folder;
        std::vector<std::wstring> items;
        Collect(items, folder);
        *title = SysAllocString(items.empty() ? L"Upload files to GitHub…" : L"Upload to GitHub with GitDrive");
        return *title ? S_OK : E_OUTOFMEMORY;
    }
    HRESULT STDMETHODCALLTYPE GetIcon(IShellItemArray*, LPWSTR* icon) override {
        if (!icon) return E_POINTER;
        std::wstring exe = ExePath();
        exe += L",0";
        *icon = SysAllocString(exe.c_str());
        return *icon ? S_OK : E_OUTOFMEMORY;
    }
    HRESULT STDMETHODCALLTYPE GetToolTip(IShellItemArray*, LPWSTR*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetCanonicalName(GUID* guid) override {
        if (!guid) return E_POINTER;
        *guid = IID_GitDriveVerb;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetState(IShellItemArray*, BOOL, EXPCMDSTATE* cmdState) override {
        if (cmdState) *cmdState = static_cast<EXPCMDSTATE>(0); // ECS_ENABLED
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE EnumSubCommands(IEnumExplorerCommand** ppEnum) override {
        if (ppEnum) *ppEnum = nullptr;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Invoke(IShellItemArray*, IBindCtx*) override {
        std::wstring folder;
        std::vector<std::wstring> items;
        Collect(items, folder);
        std::wstring exe = ExePath();
        if (exe.empty()) return E_FAIL;
        std::wstring args;
        if (!items.empty()) {
            args = L"--upload";
            for (const auto& p : items) {
                args += L" ";
                args += Quote(p);
            }
        } else if (!folder.empty()) {
            args = L"--upload-here " + Quote(folder);
        } else {
            return S_OK;
        }
        std::wstring dir = exe;
        size_t slash = dir.find_last_of(L"\\/");
        if (slash != std::wstring::npos) dir = dir.substr(0, slash);
        HINSTANCE rc = ShellExecuteW(nullptr, L"open", exe.c_str(), args.c_str(), dir.c_str(), SW_SHOWNORMAL);
        return reinterpret_cast<INT_PTR>(rc) > 32 ? S_OK : E_FAIL;
    }
    HRESULT STDMETHODCALLTYPE GetFlags(EXPCMDFLAGS* flags) override {
        if (!flags) return E_POINTER;
        *flags = ECF_DEFAULT;
        return S_OK;
    }

    // IInitializeCommand
    HRESULT STDMETHODCALLTYPE Initialize(LPCWSTR, IPropertyBag* commandProperties) override {
        _props.Reset();
        if (commandProperties) {
            commandProperties->AddRef();
            _props.Attach(commandProperties);
        }
        return S_OK;
    }

    // IObjectWithSite
    HRESULT STDMETHODCALLTYPE SetSite(IUnknown* site) override {
        _site.Reset();
        if (site) {
            site->AddRef();
            _site.Attach(site);
        }
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetSite(REFIID riid, void** ppv) override {
        if (!_site) return E_FAIL;
        return _site->QueryInterface(riid, ppv);
    }

private:
    std::wstring ExePath() {
        wchar_t buf[MAX_PATH];
        std::wstring dllPath;
        if (g_hModule && GetModuleFileNameW(g_hModule, buf, MAX_PATH)) dllPath = buf;
        size_t slash = dllPath.find_last_of(L"\\/");
        if (slash == std::wstring::npos) return L"gitdrive.exe";
        std::wstring dir = dllPath.substr(0, slash + 1); // DLL directory, trailing slash
        auto exists = [](const std::wstring& p) {
            return GetFileAttributesW(p.c_str()) != INVALID_FILE_ATTRIBUTES;
        };
        std::wstring candidate = dir + L"gitdrive.exe";
        if (exists(candidate)) return candidate;
        // Tauri installs resources into a "resources" subfolder: exe is one level up.
        std::wstring trimmed = dir.substr(0, dir.size() - 1); // strip trailing slash
        size_t prev = trimmed.find_last_of(L"\\/");
        if (prev != std::wstring::npos) {
            std::wstring parent = trimmed.substr(0, prev + 1);
            candidate = parent + L"gitdrive.exe";
            if (exists(candidate)) return candidate;
        }
        return dir + L"gitdrive.exe";
    }

    static std::wstring Quote(const std::wstring& s) {
        std::wstring out = L"\"";
        for (wchar_t c : s) {
            if (c == L'"') out += L"\\\"";
            else out += c;
        }
        out += L"\"";
        return out;
    }

    static bool ItemPath(IShellItem* item, std::wstring& out) {
        PWSTR name = nullptr;
        if (FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &name)) || !name) return false;
        out = name;
        CoTaskMemFree(name);
        return true;
    }

    // Selected items (file/folder verbs) or, for background verbs, the folder.
    void Collect(std::vector<std::wstring>& items, std::wstring& folder) {
        items.clear();
        folder.clear();
        if (!_site) return;
        ComPtr<IShellItemArray> arr;
        if (SUCCEEDED(_site.As(&arr)) && arr) {
            DWORD count = 0;
            if (SUCCEEDED(arr->GetCount(&count))) {
                for (DWORD i = 0; i < count; ++i) {
                    ComPtr<IShellItem> item;
                    if (SUCCEEDED(arr->GetItemAt(i, &item)) && item) {
                        std::wstring p;
                        if (ItemPath(item.Get(), p) && !p.empty()) items.push_back(p);
                    }
                }
            }
            if (!items.empty()) return;
        }
        ComPtr<IShellItem> folderItem;
        if (SUCCEEDED(_site.As(&folderItem)) && folderItem) {
            ItemPath(folderItem.Get(), folder);
        }
    }

    LONG _ref = 1;
    ComPtr<IUnknown> _site;
    ComPtr<IPropertyBag> _props;
};

class ClassFactory final : public IClassFactory {
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        *ppv = nullptr;
        if (riid == IID_IUnknown || riid == IID_IClassFactory) {
            *ppv = static_cast<IClassFactory*>(this);
            AddRef();
            return S_OK;
        }
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = InterlockedDecrement(&_ref);
        if (r == 0) delete this;
        return r;
    }
    HRESULT STDMETHODCALLTYPE CreateInstance(IUnknown*, REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        *ppv = nullptr;
        auto* verb = new ExplorerVerb();
        HRESULT hr = verb->QueryInterface(riid, ppv);
        verb->Release();
        return hr;
    }
    HRESULT STDMETHODCALLTYPE LockServer(BOOL lock) override {
        if (lock) InterlockedIncrement(&g_dllRef);
        else InterlockedDecrement(&g_dllRef);
        return S_OK;
    }
private:
    LONG _ref = 1;
};

extern "C" BOOL WINAPI DllMain(HINSTANCE hinst, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        g_hModule = hinst;
        DisableThreadLibraryCalls(hinst);
    }
    return TRUE;
}

STDAPI DllGetClassObject(REFCLSID clsid, REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    *ppv = nullptr;
    if (clsid != CLSID_GitDriveVerb) return CLASS_E_CLASSNOTAVAILABLE;
    if (riid != IID_IClassFactory && riid != IID_IUnknown) return E_NOINTERFACE;
    auto* factory = new ClassFactory();
    HRESULT hr = factory->QueryInterface(riid, ppv);
    factory->Release();
    return hr;
}

STDAPI DllCanUnloadNow() {
    return g_dllRef == 0 ? S_OK : S_FALSE;
}
