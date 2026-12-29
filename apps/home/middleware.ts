// THE STEPS BETWEEN THE APPS OF A SIGN-OUT (spec 445 §16). `/logout` signs the person out of this Home and sends them through
// each app in turn; every app sends them back to `/logout?fc=<n>`. Loading the page again for each one took two thirds of the
// time, so a step that only names the next app is answered here. The first visit (no `fc`) and the last are the page's: it
// ends the sessions, and it alone decides where the person may be returned to.
import { NextResponse, type NextRequest } from 'next/server';
import { nextLogoutHop } from './src/lib/front-channel-logout';

export const config = { matcher: '/logout' };

export function middleware(request: NextRequest) {
  const next = nextLogoutHop(request.nextUrl.origin, request.nextUrl.searchParams);
  if (!next) return NextResponse.next();
  const response = NextResponse.redirect(next, 307);
  response.headers.set('cache-control', 'no-store');
  return response;
}
