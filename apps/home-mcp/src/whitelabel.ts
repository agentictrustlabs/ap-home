// WHITE-LABEL — every deployment literal of the Home MCP lives here (ADR-0021): its name and what an MCP host is
// told at initialize. The Home's origin, the a2a origin and the client id are wrangler vars.
export const SERVER = {
  name: 'Home MCP',
  version: '0.1.0',
  /** What an assistant is told at initialize. */
  instructions:
    "Ask read-only questions with ask, find services with discover_agents and check them with inspect_agent. A person's agent answers only its own person. Direct the person to Home to approve, continue or perform an action. Never re-run an act to inspect its result. Read skill.md for the complete guide.",
} as const;

/** `ask` — put the person's words to their agent as them (every act parks for their signature). `act` — spec 397 §11:
 *  for a client REGISTERED to request it, acts the person pre-authorized with standing wires run without a second
 *  signature when a live wire covers them and the cap holds; everything else still parks. */
export const SCOPES = ['ask', 'act'] as const;
