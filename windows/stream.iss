; Stream installer (Inno Setup 6). Built by .github/workflows/windows.yml from the files it puts in build\.
; Installs for the current user only (no admin needed), into %LOCALAPPDATA%\Programs\Stream.
; Your people, library and progress live in %LOCALAPPDATA%\Stream\data and survive updates and uninstalling.

#define AppVer GetEnv("STREAM_VERSION")
#if AppVer == ""
  #define AppVer "0.0.0"
#endif

[Setup]
AppId={{8C1E5F0A-5B2C-4B6E-9C3A-7F0D1E2A3B4C}
AppName=Stream
AppVersion={#AppVer}
AppVerName=Stream {#AppVer}
AppPublisher=Stream
DefaultDirName={localappdata}\Programs\Stream
DisableProgramGroupPage=yes
DisableDirPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=Stream-Setup
SetupIconFile=stream.ico
UninstallDisplayIcon={app}\Stream.exe
UninstallDisplayName=Stream
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=force
RestartApplications=no

[Messages]
WelcomeLabel2=This puts Stream on your computer: your films, shows, music and books, plus free films, TV, radio and books from open online libraries.%n%nEverything it needs comes with it. Nothing else to install.

[Tasks]
Name: "desktopicon"; Description: "Put Stream on the desktop"
Name: "autostart"; Description: "Start Stream when I log in (it waits quietly in the tray by the clock)"
Name: "phones"; Description: "Let phones and tablets on my Wi-Fi use Stream (Windows asks for permission once)"

[InstallDelete]
; Old app files go first, so files removed in an update don't linger. Your data is elsewhere.
Type: filesandordirs; Name: "{app}\app"

[Files]
Source: "..\build\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Stream"; Filename: "{app}\Stream.exe"
Name: "{userdesktop}\Stream"; Filename: "{app}\Stream.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Stream"; ValueData: """{app}\Stream.exe"" --background"; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{cmd}"; Parameters: "/c netsh advfirewall firewall delete rule name=""Stream (phone access)"" & netsh advfirewall firewall add rule name=""Stream (phone access)"" dir=in action=allow program=""{app}\node\node.exe"" profile=private,public enable=yes"; Verb: runas; Flags: shellexec runhidden waituntilterminated; Tasks: phones; Check: not WizardSilent; StatusMsg: "Letting phones on your Wi-Fi in…"
Filename: "{app}\Stream.exe"; Description: "Open Stream now"; Flags: nowait postinstall

[UninstallRun]
Filename: "{cmd}"; Parameters: "/c taskkill /f /im Stream.exe"; Flags: runhidden; RunOnceId: "StopTray"
Filename: "powershell.exe"; Parameters: "-NoProfile -Command ""Get-Process node -ErrorAction SilentlyContinue | Where-Object {{ $_.Path -like '{app}\*' } | Stop-Process -Force"""; Flags: runhidden; RunOnceId: "StopServer"

[Code]
var
  OldPage: TInputDirWizardPage;

function DataDir: String;
begin
  Result := ExpandConstant('{localappdata}\Stream\data');
end;

procedure InitializeWizard;
begin
  OldPage := CreateInputDirPage(wpSelectTasks, 'Bring your library over',
    'Used Stream before from a downloaded folder?',
    'If you started Stream before with start-windows.bat, choose that folder and your people, library, My List and where you were come with you.' + #13#10 + #13#10 +
    'New to Stream? Leave this empty and click Next.', False, '');
  OldPage.Add('Old Stream folder (the one with start-windows.bat in it):');
  OldPage.Values[0] := '';
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = OldPage.ID) and DirExists(DataDir);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (CurPageID = OldPage.ID) and (Trim(OldPage.Values[0]) <> '') and not DirExists(AddBackslash(Trim(OldPage.Values[0])) + 'data') then
  begin
    MsgBox('There''s no "data" folder in there. Choose the folder that has start-windows.bat in it, or leave it empty.', mbError, MB_OK);
    Result := False;
  end;
end;

procedure StopStream;
var
  R: Integer;
begin
  Exec(ExpandConstant('{cmd}'), '/c taskkill /f /im Stream.exe', '', SW_HIDE, ewWaitUntilTerminated, R);
  Exec('powershell.exe', '-NoProfile -Command "Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like ''' +
    ExpandConstant('{app}') + '\*'' } | Stop-Process -Force"', '', SW_HIDE, ewWaitUntilTerminated, R);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopStream;
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  R: Integer;
  Old: String;
begin
  if (CurStep = ssPostInstall) and not WizardSilent then
  begin
    Old := Trim(OldPage.Values[0]);
    if (Old <> '') and not DirExists(DataDir) then
    begin
      WizardForm.StatusLabel.Caption := 'Bringing your library over…';
      Exec(ExpandConstant('{sys}\robocopy.exe'), '"' + AddBackslash(Old) + 'data" "' + DataDir + '" /E /R:1 /W:1 /NFL /NDL /NJH /NJS', '', SW_HIDE, ewWaitUntilTerminated, R);
    end;
  end;
end;
