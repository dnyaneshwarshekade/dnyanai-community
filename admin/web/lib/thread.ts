// Preserve the environment for the optional handoff to the full T3 client.
export function threadHref(link: string) {
  const match = /^https:\/\/app\.t3\.codes\/threads\/([\w.-]+)\/([\w.:-]+)$/.exec(link);
  return match ? '#agents/thread/' + match[1] + '/' + match[2] : link;
}
