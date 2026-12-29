// GLIBC-SA-2026-0036 concerns locale data generated from two charmaps.
// The gconv shared objects are not those charmaps. Upstream changed only
// localedata/charmaps/{CP1255,CP1258} in 622b721b2376ca512bcc4e671c26f1de9555d9a8.
export function localeFinding(report, platform) {
  const arch = platform.split('/')[1];
  const blocking = report.Results.flatMap(target => target.Vulnerabilities ?? [])
    .filter(v => ['HIGH', 'CRITICAL'].includes(v.Severity));
  const [issue] = blocking;
  const purl = `pkg:deb/debian/libc6@2.41-12%2Bdeb13u6?arch=${arch}&distro=debian-13.8`;
  if (blocking.length !== 1 || issue.VulnerabilityID !== 'CVE-2026-146838' ||
      issue.Severity !== 'HIGH' || issue.PkgIdentifier?.PURL !== purl ||
      report.Metadata?.ImageConfig?.architecture !== arch ||
      !/^sha256:[a-f0-9]{64}$/.test(report.Metadata.ImageID)) return null;
  return { arch, purl, imageId: report.Metadata.ImageID };
}

export function localeAbsent(files, arch) {
  const triplet = { amd64: 'x86_64', arm64: 'aarch64' }[arch];
  const names = files.split('\n').map(name => name.replace(/^\.\//, ''));
  return Boolean(triplet && names.includes('nodejs/bin/node') &&
    names.includes(`usr/lib/${triplet}-linux-gnu/libc.so.6`) &&
    !names.some(name => /(^|\/)(LC_CTYPE|locale-archive[^/]*|localedef|CP125[58](?:\.gz)?)$/i.test(name)));
}
