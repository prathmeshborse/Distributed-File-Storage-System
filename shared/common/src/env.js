// Reads settings from environment variables and collects every problem at once,
// so a misconfigured service stops at startup with one clear message.
//
//   const env = envReader(process.env);
//   const port = env.int('PORT', 3000, { min: 1, max: 65535 });
//   env.check(); // throws if anything above was invalid

export const DEV_SECRET = 'dev-secret';

export function envReader(source) {
  const errors = [];

  function int(name, fallback, { min = -Infinity, max = Infinity } = {}) {
    const raw = source[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      errors.push(`${name} must be a whole number between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return n;
  }

  function str(name, fallback, { pattern } = {}) {
    const raw = source[name];
    if (raw === undefined || raw === '') return fallback;
    if (pattern && !pattern.test(raw)) {
      errors.push(`${name} has an invalid value "${raw}"`);
      return fallback;
    }
    return raw;
  }

  function bool(name, fallback) {
    const raw = source[name];
    if (raw === undefined || raw === '') return fallback;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    errors.push(`${name} must be true or false (got "${raw}")`);
    return fallback;
  }

  // Add a rule that involves more than one setting.
  function require(condition, message) {
    if (!condition) errors.push(message);
  }

  function check(serviceName = 'config') {
    if (errors.length > 0) {
      throw new Error(`${serviceName}: invalid settings\n  - ${errors.join('\n  - ')}`);
    }
  }

  return { int, str, bool, require, check, errors };
}
