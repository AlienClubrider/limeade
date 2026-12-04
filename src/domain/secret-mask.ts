// Values that look like secrets in a command line, masked before it is kept or shown. The same rules as the
// activity rows (public/step-line.js maskSecrets); test/trace-collectors.test.ts checks they agree.

export function maskSecrets(cmd: string): string {
  return cmd
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASS|PWD|AUTH)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=•••')
    .replace(/(--?(?:token|password|passwd|pass|secret|api-key|apikey|key|auth)[= ])("[^"]*"|'[^']*'|\S+)/gi, '$1•••')
    .replace(/(\b(?:Bearer|Basic|token)\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, '$1•••')
    .replace(/(:\/\/[^\s:@\/]+:)[^\s@\/]+@/g, '$1•••@')
    .replace(/([?&](?:access_token|token|key|api_key|apikey|secret|password|sig|signature)=)[^&\s'"]+/gi, '$1•••')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr]|glpat|AKIA)[-_A-Za-z0-9]{12,}/g, '•••')
    .replace(/(?<![\w\/.-])(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{32,}={0,2}(?![\w\/.-])/g, '•••')
}
