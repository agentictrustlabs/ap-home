import { setupFeature } from '../../lib/app-return';
// UI availability only. Each operation still needs the person's current
// session, proof and permissions on the service that performs it.
import type { NavItem } from './nav';

const supported = new Set([
  '/', '/profile', '/settings', '/security', '/grants', '/credentials',
  '/work', '/library', '/friends', '/memory', '/playbook', '/search', '/records',
]);

export const unavailableReason = 'Unavailable before account deployment.';

export function personRouteAvailable(href: string): boolean {
  return supported.has(href);
}

export function personItem(item: NavItem): NavItem {
  if (item.disabledReason || personRouteAvailable(item.href) || setupFeature(item.href)) return item;
  return { ...item, disabledReason: unavailableReason };
}
