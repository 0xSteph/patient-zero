// Imported first by every program here, for its effect. Windows looks for a program in the current
// folder before anywhere else, so a repo that ships its own tasklist.exe or git.exe would have it
// started by the scan that was meant to check it.
process.env.NoDefaultCurrentDirectoryInExePath = '1';
