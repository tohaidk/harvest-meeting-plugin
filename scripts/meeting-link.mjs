/** The same meeting has the same value, whatever follows the link (?authuser=1, a trailing slash). */
export function meetingOf(link) {
  const { host, pathname } = new URL(link);
  return (host + pathname.replace(/\/+$/, '')).toLowerCase();
}
