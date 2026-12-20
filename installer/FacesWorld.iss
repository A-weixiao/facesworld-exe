; ============================================================
; Face's World 维基 桌面端 —— Inno Setup 安装脚本
; ============================================================
;
; 用法（由 installer/build.ps1 调用；也可手动 ISCC 编译）：
;   ISCC.exe /DAppVersion=1.0.8 /DStageDir=<待安装文件目录>
;             /DOutputDir=<输出目录> /DOutputBaseFilename=1.0.8
;             /DSetupIcon=<app.ico 绝对路径> installer\FacesWorld.iss
;
; Rust 重写预览版额外加 /DRustVariant=1，并使用 AppVersion=1.0.8-alpha。
;
; 两个变体使用不同的 AppId 与安装目录：稳定版（C#）历代共用一个 AppId，
; 新版本直接覆盖升级；Rust 预览版是独立条目，可与稳定版并存，互不覆盖。
; 两者共用 %LOCALAPPDATA%\FacesWorld 下的用户数据（登录态、资源包等），
; 安装 / 卸载都不会碰那个目录，也不会删除用户放在 resourcepacks\ 里的内容。
;
; 均为框架依赖模式：C# 版需要 .NET 8 桌面运行时（x64）+ WebView2 Runtime，
; 安装前会检测并给出提示（仍允许继续安装）。Rust 版为原生 exe，只需要
; WebView2 Runtime。
; ============================================================

#ifndef AppVersion
  #define AppVersion "1.0.8"
#endif
#ifdef RustVariant
  #define AppName "Face's World 维基（Rust 预览版）"
  #define ShortcutName "Face's World 维基（Rust 预览版）"
  #define InstallDirName "Face's World Rust Preview"
  #define GroupName "Face's World Rust Preview"
  #define NeedDotNet 0
  #define IsRust 1
#else
  #define AppName "Face's World 维基"
  #define ShortcutName "Face's World 维基"
  #define InstallDirName "Face's World"
  #define GroupName "Face's World"
  #define NeedDotNet 1
  #define IsRust 0
#endif

#ifndef StageDir
  #error StageDir 必须通过 /DStageDir=<待安装文件目录> 指定
#endif
#ifndef OutputDir
  #error OutputDir 必须通过 /DOutputDir=<输出目录> 指定
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename AppVersion
#endif
#ifndef SetupIcon
  #define SetupIcon "..\src\app.ico"
#endif

[Setup]
#ifdef RustVariant
AppId={{5F0C3A4E-9D1B-4C7E-8B2A-6E3D7C1F0A92}
#else
AppId={{B6C0F2A1-7E3D-4A59-9B14-2F8D6C1A0E01}
#endif
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Face's World
AppPublisherURL=https://facesworld.gn0.cc
AppSupportURL=https://github.com/A-weixiao/facesworld-exe/issues
AppUpdatesURL=https://github.com/A-weixiao/facesworld-exe/releases
DefaultDirName={autopf}\{#InstallDirName}
DefaultGroupName={#GroupName}
DisableProgramGroupPage=yes
; 默认按当前用户安装（不需要管理员）；用户仍可在对话框里选择为所有用户安装
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile={#SetupIcon}
UninstallDisplayIcon={app}\FacesWorld.exe
LanguageDetectionMethod=none
; 版本号带 -alpha 之类后缀时也按字符串显示，不做降级判断报错
AllowNoIcons=yes

[Languages]
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："; Flags: unchecked

[Files]
; StageDir 由构建脚本准备好（只含程序自身文件，不含用户资源包目录）
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
; 资源包目录归用户所有：首次安装时创建，卸载时永不删除
Name: "{app}\resourcepacks"; Flags: uninsneveruninstall

[Icons]
Name: "{group}\{#ShortcutName}"; Filename: "{app}\FacesWorld.exe"
Name: "{autodesktop}\{#ShortcutName}"; Filename: "{app}\FacesWorld.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\FacesWorld.exe"; Description: "启动 {#ShortcutName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  DotNetDesktopKey = 'SOFTWARE\dotnet\Setup\InstalledVersions\x64\sharedfx\Microsoft.WindowsDesktop.App';
  WebView2Key = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function HasVersion8(const Names: TArrayOfString): Boolean;
var
  I: Integer;
  V: String;
begin
  Result := False;
  for I := 0 to GetArrayLength(Names) - 1 do
  begin
    V := Names[I];
    if (V = '8.0') or (Copy(V, 1, 4) = '8.0.') then
      Result := True;
  end;
end;

function DirHasVersion8(const Base: String): Boolean;
var
  FindRec: TFindRec;
begin
  Result := False;
  if FindFirst(Base + '\8.0*', FindRec) then
  try
    repeat
      if (FindRec.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
        Result := True;
    until Result or not FindNext(FindRec);
  finally
    FindClose(FindRec);
  end;
end;

function DotNet8DesktopInstalled(): Boolean;
var
  Names: TArrayOfString;
begin
  Result := False;
  if RegGetValueNames(HKLM, DotNetDesktopKey, Names) or RegGetValueNames(HKLM64, DotNetDesktopKey, Names)
    or RegGetValueNames(HKCU, DotNetDesktopKey, Names) or RegGetValueNames(HKCU64, DotNetDesktopKey, Names) then
    Result := HasVersion8(Names);
  if not Result then
    Result := DirHasVersion8(ExpandConstant('{commonpf}\dotnet\shared\Microsoft.WindowsDesktop.App'))
      or DirHasVersion8(ExpandConstant('{commonpf32}\dotnet\shared\Microsoft.WindowsDesktop.App'));
end;

function WebView2Installed(): Boolean;
var
  V: String;
begin
  Result := (RegQueryStringValue(HKLM32, WebView2Key, 'pv', V) and (V <> '') and (V <> '0.0.0.0'))
    or (RegQueryStringValue(HKLM, WebView2Key, 'pv', V) and (V <> '') and (V <> '0.0.0.0'))
    or (RegQueryStringValue(HKCU, WebView2Key, 'pv', V) and (V <> '') and (V <> '0.0.0.0'));
end;

function InitializeSetup(): Boolean;
var
  Msg: String;
begin
  Result := True;
  // 静默安装不弹窗，避免自动化 / 批量部署被阻塞
  if WizardSilent() then
    Exit;
  Msg := '';
  if ({#NeedDotNet} = 1) and (not DotNet8DesktopInstalled()) then
  begin
    Msg := Msg + '未检测到 .NET 8 桌面运行时（x64），Face''s World 维基需要它才能启动。' + #13#10
      + '下载地址：https://dotnet.microsoft.com/download/dotnet/8.0' + #13#10 + #13#10;
  end;
  if not WebView2Installed() then
  begin
    Msg := Msg + '未检测到 Microsoft Edge WebView2 Runtime，程序需要它来显示界面。' + #13#10
      + '下载地址：https://developer.microsoft.com/microsoft-edge/webview2/' + #13#10 + #13#10;
  end;
  if Msg <> '' then
    MsgBox(Msg + '你仍然可以继续安装，但请先装好上述运行时再启动程序。', mbInformation, MB_OK);
end;