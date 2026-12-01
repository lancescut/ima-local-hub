#define MyAppName "ImaLocalHub"
; 版本号唯一来源为 package.json：请用 scripts\build-win.ps1 构建，它会传入 /DMyAppVersion。
#ifndef MyAppVersion
  #error 请使用 scripts\build-win.ps1 构建（版本号取自 package.json）
#endif
#define MyAppPublisher "lancescut"

[Setup]
AppId={{8E4C2A1F-6B7D-4E3A-9C5E-IMALOCALHUB01}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\{#MyAppName}
UsePreviousAppDir=yes
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
SetupMutex=ImaLocalHub.Setup
CloseApplications=yes
RestartApplications=no
OutputDir=..\dist
OutputBaseFilename=ImaLocalHub-Setup-{#MyAppVersion}
SetupIconFile=icon.ico
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={app}\icon.ico

[Languages]
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[Files]
Source: "..\hub.js"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\docs\*.md"; DestDir: "{app}\docs"; Flags: ignoreversion
Source: "..\lib\*"; DestDir: "{app}\lib"; Flags: ignoreversion recursesubdirs
Source: "..\public\*"; DestDir: "{app}\public"; Flags: ignoreversion recursesubdirs
Source: "runtime-win\node.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion
Source: "launch-hub.bat"; DestDir: "{app}"; Flags: ignoreversion
Source: "launch.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "launch.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "windows-common.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "upgrade.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "windows-common.ps1"; Flags: dontcopy
Source: "upgrade.ps1"; Flags: dontcopy
Source: "icon.ico"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userstartup}\ImaLocalHub"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\launch.vbs"" --background"; WorkingDir: "{app}"; IconFilename: "{app}\icon.ico"
Name: "{userprograms}\ImaLocalHub"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\launch.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\icon.ico"
Name: "{userdesktop}\ImaLocalHub"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\launch.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\icon.ico"

[InstallDelete]
Type: files; Name: "{app}\run-hub.bat"

[Code]
var
  DataPage: TInputOptionWizardPage;
  InstallPath: String;

procedure InitializeWizard;
begin
  InstallPath := ExpandConstant('{localappdata}\Programs\ImaLocalHub');
  RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{8E4C2A1F-6B7D-4E3A-9C5E-IMALOCALHUB01}_is1', 'InstallLocation', InstallPath);
  InstallPath := RemoveBackslashUnlessRoot(InstallPath);
  if InstallPath = '' then InstallPath := ExpandConstant('{localappdata}\Programs\ImaLocalHub');
  { Ignore /DIR overrides: an update must replace the registered installation. }
  WizardForm.DirEdit.Text := InstallPath;
  DataPage := CreateInputOptionPage(wpWelcome, '更新应用与数据', '新版将替换旧版，电脑上只保留一套 ImaLocalHub。', '请选择如何处理已有配置、密钥与日志：', True, False);
  DataPage.Add('保留已有数据（推荐）');
  DataPage.Add('清空应用数据，重新配置（不删除模型或 Tailscale 账号）');
  DataPage.SelectedValueIndex := 0;
end;

function RunHelper(Mode: String; Reset: Boolean): Boolean;
var
  ResultCode: Integer;
  Args: String;
begin
  Args := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\upgrade.ps1') + '" -Mode ' + Mode + ' -AppDir "' + InstallPath + '"';
  if Reset then Args := Args + ' -ResetData';
  Result := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Args, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  WizardForm.DirEdit.Text := InstallPath;
  ExtractTemporaryFile('upgrade.ps1');
  ExtractTemporaryFile('windows-common.ps1');
  Result := '';
  if not RunHelper('Prepare', False) then Result := '无法安全关闭或确认旧版应用。请关闭 ImaLocalHub 后重试；尚未替换程序文件。';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var ResultCode: Integer;
begin
  if CurStep = ssPostInstall then begin
    if not RunHelper('Finish', DataPage.SelectedValueIndex = 1) then begin
      MsgBox('程序文件已更新，但旧版清理或数据处理失败。请重新运行安装程序完成更新。', mbError, MB_OK);
      Exit;
    end;
    ExecAsOriginalUser(ExpandConstant('{sys}\wscript.exe'), '"' + ExpandConstant('{app}\launch.vbs') + '"', '', SW_HIDE, ewNoWait, ResultCode);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var ResultCode: Integer;
begin
  if CurUninstallStep = usUninstall then begin
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\upgrade.ps1') + '" -Mode Uninstall -AppDir "' + ExpandConstant('{app}') + '"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
      RaiseException('无法关闭应用，请关闭 ImaLocalHub 后再卸载。');
    { 2 = 应用已停止，但 Funnel 公网映射未能自动撤销：继续卸载并提示手动处理。 }
    if ResultCode = 2 then
      MsgBox('ImaLocalHub 已停止，但未能自动撤销 Tailscale Funnel 公网映射。卸载完成后请运行 tailscale funnel status 查看，并用 tailscale funnel --https=<端口> off 关闭对应映射。', mbInformation, MB_OK)
    else if ResultCode <> 0 then
      RaiseException('无法关闭应用，请关闭 ImaLocalHub 后再卸载。');
  end;
end;
