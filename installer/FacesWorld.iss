; ============================================================
; Face's World 维基 桌面端 —— Inno Setup 安装脚本（Rust 外壳）
; ============================================================
;
; 用法（由 installer/build.ps1 调用；也可手动 ISCC 编译）：
;   ISCC.exe /DAppVersion=1.1.1 /DStageDir=<待安装文件目录>
;             /DOutputDir=<输出目录> /DOutputBaseFilename=FacesWorld-1.1.1-windows-x64-rust
;             /DSetupIcon=<appicon.ico 绝对路径> installer\FacesWorld.iss
;
; 只有一个变体：Rust 外壳（原生 FacesWorld.exe + WebView2Loader.dll）。
; 只需要 WebView2 Runtime，不依赖 .NET。AppId 沿用 Rust 版一直使用的那个，
; 当前版本 1.1.1 是 v1.1.0 的修订版（由早期 Rust 预览 1.0.8-alpha → 测试版 1.1.0-alpha → 正式版 1.1.0 演进而来）。
; 用户数据在 %LOCALAPPDATA%\FacesWorld 下（登录态、资源包等），安装 / 卸载
; 都不会碰那个目录，也不会删除用户放在 resourcepacks\ 里的内容。
; ============================================================

#ifndef AppVersion
  #define AppVersion "1.1.1"
#endif
#ifndef AppName
  #define AppName "Face's World 维基"
#endif
#ifndef InstallDirName
  #define InstallDirName "Face's World"
#endif
#ifndef GroupName
  #define GroupName "Face's World"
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
  #define SetupIcon "..\src\appicon.ico"
#endif

[Setup]
AppId={{5F0C3A4E-9D1B-4C7E-8B2A-6E3D7C1F0A92}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Face's World
AppPublisherURL=https://facesworld.gn0.cc
AppSupportURL=https://github.com/A-weixiao/facesworld-pc/issues
AppUpdatesURL=https://github.com/A-weixiao/facesworld-pc/releases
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
; 自动更新会以 /SILENT /CLOSEAPPLICATIONS /RESTARTAPPLICATIONS 启动安装包：
; 允许安装器通过 Restart Manager 请求关闭正在运行的旧实例，并在装完后重新启动新版。
CloseApplications=yes
RestartApplications=yes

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
Name: "{group}\{#GroupName}"; Filename: "{app}\FacesWorld.exe"
Name: "{autodesktop}\{#GroupName}"; Filename: "{app}\FacesWorld.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\FacesWorld.exe"; Description: "启动 {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  WebView2Key = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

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
  if not WebView2Installed() then
  begin
    Msg := Msg + '未检测到 Microsoft Edge WebView2 Runtime，程序需要它来显示界面。' + #13#10
      + '下载地址：https://developer.microsoft.com/microsoft-edge/webview2/' + #13#10 + #13#10;
  end;
  if Msg <> '' then
    MsgBox(Msg + '你仍然可以继续安装，但请先装好上述运行时再启动程序。', mbInformation, MB_OK);
end;
