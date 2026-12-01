Option Explicit
Dim shell, files, root, background
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
root = files.GetParentFolderName(WScript.ScriptFullName)
background = ""
If WScript.Arguments.Count > 0 Then
  If WScript.Arguments(0) = "--background" Then background = " -Background"
End If
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & root & "\launch.ps1""" & background, 0, False
