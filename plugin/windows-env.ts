// Orca starts plugin workers with a reduced environment (about 20 variables, seen 2026-12-06 in
// Orca 1.4.290). The standard folder variables of Windows are missing, and NVIDIA's NVML library
// cannot start without `ProgramFiles`/`ProgramW6432`: `nvidia-smi` then answers "Failed to
// initialize NVML: Unknown Error", the core cannot measure the free GPU memory and does not start
// llama-server. So the worker adds the missing standard variables before it starts the core.
// Variables that are present are never changed.

export function withWindowsDefaults(env: Record<string, string | undefined>, platform: string = process.platform): Record<string, string | undefined> {
  if (platform !== 'win32') return env;
  const has = (name: string) => Object.keys(env).some((k) => k.toLowerCase() === name.toLowerCase() && env[k]);
  const get = (name: string) => env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase()) ?? ''];
  const drive = get('SystemDrive') || (get('SystemRoot') ?? 'C:\\Windows').slice(0, 2) || 'C:';
  const pf = `${drive}\\Program Files`;
  const pf86 = `${drive}\\Program Files (x86)`;
  const defaults: Record<string, string> = {
    ProgramFiles: pf,
    ProgramW6432: pf,
    'ProgramFiles(x86)': pf86,
    CommonProgramFiles: `${pf}\\Common Files`,
    CommonProgramW6432: `${pf}\\Common Files`,
    'CommonProgramFiles(x86)': `${pf86}\\Common Files`,
    ProgramData: `${drive}\\ProgramData`,
    ALLUSERSPROFILE: `${drive}\\ProgramData`,
    PUBLIC: `${drive}\\Users\\Public`,
    OS: 'Windows_NT',
  };
  const out = { ...env };
  for (const [k, v] of Object.entries(defaults)) if (!has(k)) out[k] = v;
  return out;
}
