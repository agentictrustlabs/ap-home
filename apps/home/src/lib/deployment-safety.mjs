// Home is hosted separately from the Workers. Read the actual build environment.
// Vercel's "production" target can host an explicitly declared development estate.
export function assertHomeDeployment(env) {
  const development = env.VERCEL_ENV !== 'preview' && env.ESTATE_STAGE === 'development';
  const enabled = development && env.DEMO_PERSONAS_ENABLED === 'true';
  const bad = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === '') continue;
    const credential = /^(?:NEXT_PUBLIC_)?DEMO_(?:PERSONA_KEYS.*|.*(?:PRIVATE_KEY|SECRET|PASSWORD|TOKEN|MNEMONIC))$/.test(key);
    const flag = /^(?:DEMO_PERSONAS_ENABLED|DEMO_PERSONA_SYSTEM_SIGNING|NEXT_PUBLIC_ENABLE_DEMO_PEOPLE|DEMO_CONNECT_ENABLED)$/.test(key);
    if (key === 'DEV_OTP_ECHO' && !development && value !== 'false') bad.push(key);
    if (credential && (!enabled || key.startsWith('NEXT_PUBLIC_'))) bad.push(key);
    if (!enabled && ((flag && value !== 'false') || key === 'DEMO_APPROVAL_STEWARD')) bad.push(key);
  }
  if (bad.length) throw new Error('Home deployment refused. Remove unsafe demo settings ' + bad.join(', '));
}
