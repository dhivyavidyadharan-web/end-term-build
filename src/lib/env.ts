export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}
export function envOpt(name: string): string | undefined {
  return process.env[name] || undefined;
}
