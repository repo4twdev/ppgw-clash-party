// Copyright (c) 2026, https://blog.03k.org. All rights reserved.

use crate::cn_domain::CnDomainMatcher;
use crate::config::TopologyMode;
use arc_swap::ArcSwap;
use sb_dns::FakeIpPool;
use sb_dns::is_valid_fakeip_domain;
use sb_dns::message::{
    self, CLASS_IN, RCODE_FORMERR, RCODE_NOTIMP, RCODE_NXDOMAIN, RCODE_SERVFAIL, TYPE_A, TYPE_AAAA,
    parse_query,
};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::UdpSocket;
use tokio::sync::watch;

const CN_UPSTREAM_TIMEOUT: Duration = Duration::from_millis(1500);

pub struct DnsPolicy {
    pub topology: TopologyMode,
    pub cn_dns: SocketAddr,
    pub cn_matcher: Arc<CnDomainMatcher>,
}

impl Default for DnsPolicy {
    fn default() -> Self {
        Self {
            topology: TopologyMode::StaticRoute,
            cn_dns: "223.5.5.5:53".parse().unwrap(),
            cn_matcher: Arc::new(CnDomainMatcher::with_builtins()),
        }
    }
}

pub fn bind_dns(addr: SocketAddr) -> std::io::Result<UdpSocket> {
    sb_tproxy::udp::bind_udp_reuseaddr(addr)
}

pub async fn run_dns_server(
    sock: UdpSocket,
    pool: Arc<FakeIpPool>,
    policy: Arc<ArcSwap<DnsPolicy>>,
    mut shutdown: watch::Receiver<bool>,
) {
    let sock = Arc::new(sock);
    let mut buf = [0u8; 1500];
    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => { if *shutdown.borrow() { break; } }
            res = sock.recv_from(&mut buf) => match res {
                Ok((n, peer)) => {
                    let pol = policy.load_full();
                    if pol.topology == TopologyMode::Standalone && should_forward_cn(&buf[..n], &pol) {
                        let pkt = buf[..n].to_vec();
                        let sock = Arc::clone(&sock);
                        let cn_dns = pol.cn_dns;
                        tokio::spawn(async move {
                            let resp = forward_cn_query(&pkt, cn_dns).await;
                            if let Err(e) = sock.send_to(&resp, peer).await {
                                tracing::debug!(%peer, ?e, "dns cn forward send_to failed");
                            }
                        });
                    } else {
                        let resp = handle_query(&buf[..n], &pool);
                        if let Err(e) = sock.send_to(&resp, peer).await {
                            tracing::debug!(%peer, ?e, "dns send_to failed");
                        }
                    }
                }
                Err(e) => {
                    tracing::warn!(?e, "dns recv_from error; backoff 50ms");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
    }
    tracing::info!("dns server stopped");
}

fn should_forward_cn(buf: &[u8], policy: &DnsPolicy) -> bool {
    let Ok(q) = parse_query(buf) else {
        return false;
    };
    q.qclass == CLASS_IN
        && matches!(q.qtype, TYPE_A | TYPE_AAAA)
        && policy.cn_matcher.is_cn(&q.name)
}

async fn forward_cn_query(query_pkt: &[u8], cn_dns: SocketAddr) -> Vec<u8> {
    let bind_addr: SocketAddr = if cn_dns.is_ipv6() {
        "[::]:0".parse().unwrap()
    } else {
        "0.0.0.0:0".parse().unwrap()
    };
    let Ok(up) = UdpSocket::bind(bind_addr).await else {
        return message::error_response(query_pkt, RCODE_SERVFAIL);
    };
    if up.send_to(query_pkt, cn_dns).await.is_err() {
        return message::error_response(query_pkt, RCODE_SERVFAIL);
    }
    let mut rbuf = [0u8; 4096];
    match tokio::time::timeout(CN_UPSTREAM_TIMEOUT, up.recv_from(&mut rbuf)).await {
        Ok(Ok((n, _))) if n >= 12 => rbuf[..n].to_vec(),
        _ => message::error_response(query_pkt, RCODE_SERVFAIL),
    }
}

fn handle_query(buf: &[u8], pool: &FakeIpPool) -> Vec<u8> {
    let q = match parse_query(buf) {
        Ok(q) => q,
        Err(e) => {
            tracing::debug!(?e, "dns parse failed; FORMERR");
            return message::error_response(buf, RCODE_FORMERR);
        }
    };
    if q.qclass != CLASS_IN {
        return q.error(RCODE_NOTIMP);
    }
    match q.qtype {
        TYPE_A => {

            if !is_valid_fakeip_domain(&q.name) {
                tracing::debug!(name = %q.name, "invalid/reserved domain; no fakeip (NXDOMAIN)");
                return q.error(RCODE_NXDOMAIN);
            }
            let ip = pool.intern(&q.name);
            tracing::debug!(name = %q.name, %ip, "fakeip assigned");
            q.answer_a(ip, pool.ttl())
        }

        _ => q.nodata(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sb_dns::FakeIpConfig;
    use sb_dns::message::{CLASS_IN, RCODE_NXDOMAIN, TYPE_A, TYPE_AAAA, TYPE_HTTPS};

    fn test_pool() -> Arc<FakeIpPool> {
        Arc::new(
            FakeIpPool::new(FakeIpConfig {
                cidr: "7.0.0.0/8".parse().unwrap(),
                max_entries: 1024,
                ttl: 3,
                shards: 16,
            })
            .unwrap(),
        )
    }

    fn make_query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(&id.to_be_bytes());
        b.extend_from_slice(&0x0100u16.to_be_bytes());
        b.extend_from_slice(&1u16.to_be_bytes());
        b.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
        for label in name.split('.') {
            b.push(label.len() as u8);
            b.extend_from_slice(label.as_bytes());
        }
        b.push(0);
        b.extend_from_slice(&qtype.to_be_bytes());
        b.extend_from_slice(&CLASS_IN.to_be_bytes());
        b
    }

    #[test]
    fn a_query_gets_fakeip_and_reverse_resolves() {
        let pool = test_pool();
        let resp = handle_query(&make_query(0x42, "example.com", TYPE_A), &pool);

        assert_eq!(resp[2] & 0x80, 0x80);
        assert_eq!(&resp[6..8], &[0, 1]);

        let ip = std::net::Ipv4Addr::new(
            resp[resp.len() - 4],
            resp[resp.len() - 3],
            resp[resp.len() - 2],
            resp[resp.len() - 1],
        );
        assert!(pool.contains(std::net::IpAddr::V4(ip)));

        assert_eq!(pool.lookback(ip).as_deref(), Some("example.com"));
    }

    #[test]
    fn aaaa_and_https_are_nodata() {
        let pool = test_pool();
        for qt in [TYPE_AAAA, TYPE_HTTPS] {
            let resp = handle_query(&make_query(1, "example.com", qt), &pool);
            assert_eq!(resp[2] & 0x80, 0x80, "QR set");
            assert_eq!(&resp[6..8], &[0, 0], "qtype {qt}: NODATA (ANCOUNT=0)");
        }

        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn malformed_query_is_formerr_no_panic() {
        let pool = test_pool();
        let resp = handle_query(&[0x00, 0x01, 0x02], &pool);
        assert_eq!(resp[3] & 0x0F, RCODE_FORMERR);

        for junk in [&b""[..], &[0xff; 12][..], &[0x00; 1][..]] {
            let _ = handle_query(junk, &pool);
        }
    }

    #[test]
    fn invalid_domain_nxdomain_no_alloc() {
        let pool = test_pool();
        for name in [
            "host.local",
            "x.onion",
            "noTLD",
            "1.2.3.4.in-addr.arpa",
            "under_score.com",
        ] {
            let resp = handle_query(&make_query(9, name, TYPE_A), &pool);
            assert_eq!(resp[2] & 0x80, 0x80, "QR set");
            assert_eq!(resp[3] & 0x0F, RCODE_NXDOMAIN, "{name}: expected NXDOMAIN");
            assert_eq!(&resp[6..8], &[0, 0], "{name}: no answer");
        }
        assert_eq!(
            pool.len(),
            0,
            "invalid/reserved domains must not allocate fakeip"
        );
    }

    #[test]
    fn same_name_stable_ip() {
        let pool = test_pool();
        let r1 = handle_query(&make_query(1, "stable.com", TYPE_A), &pool);
        let r2 = handle_query(&make_query(2, "stable.com", TYPE_A), &pool);
        assert_eq!(
            r1[r1.len() - 4..],
            r2[r2.len() - 4..],
            "same domain → same fakeip"
        );
    }

    #[tokio::test]
    async fn standalone_mode_forwards_cn_domains_and_fakeips_foreign() {
        let cn_up = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let cn_addr = cn_up.local_addr().unwrap();
        tokio::spawn(async move {
            let mut b = [0u8; 1500];
            while let Ok((n, peer)) = cn_up.recv_from(&mut b).await {
                if let Ok(q) = parse_query(&b[..n]) {
                    let ans = q.answer_a(std::net::Ipv4Addr::new(39, 156, 66, 10), 120);
                    let _ = cn_up.send_to(&ans, peer).await;
                }
            }
        });

        let srv = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let srv_addr = srv.local_addr().unwrap();
        let pool = test_pool();
        let policy = Arc::new(ArcSwap::from_pointee(DnsPolicy {
            topology: TopologyMode::Standalone,
            cn_dns: cn_addr,
            cn_matcher: Arc::new(CnDomainMatcher::with_builtins()),
        }));
        let (tx, rx) = watch::channel(false);
        let pool_c = Arc::clone(&pool);
        let pol_c = Arc::clone(&policy);
        let task = tokio::spawn(async move {
            run_dns_server(srv, pool_c, pol_c, rx).await;
        });

        let cli = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut rbuf = [0u8; 1500];

        // 1. CN domain in Standalone mode -> real IP from cn_dns (39.156.66.10)
        cli.send_to(&make_query(0x11, "www.baidu.com", TYPE_A), srv_addr)
            .await
            .unwrap();
        let (n, _) = cli.recv_from(&mut rbuf).await.unwrap();
        assert_eq!(&rbuf[n - 4..n], &[39, 156, 66, 10]);
        assert_eq!(pool.len(), 0, "CN domain must not enter FakeIP pool");

        // 2. Foreign domain in Standalone mode -> FakeIP in 7.0.0.0/8
        cli.send_to(&make_query(0x12, "www.google.com", TYPE_A), srv_addr)
            .await
            .unwrap();
        let (n2, _) = cli.recv_from(&mut rbuf).await.unwrap();
        assert_eq!(rbuf[n2 - 4], 7);
        assert_eq!(pool.len(), 1);

        // 3. Hot-reload to StaticRoute mode -> CN domain now also gets FakeIP
        policy.store(Arc::new(DnsPolicy {
            topology: TopologyMode::StaticRoute,
            cn_dns: cn_addr,
            cn_matcher: Arc::new(CnDomainMatcher::with_builtins()),
        }));
        cli.send_to(&make_query(0x13, "www.baidu.com", TYPE_A), srv_addr)
            .await
            .unwrap();
        let (n3, _) = cli.recv_from(&mut rbuf).await.unwrap();
        assert_eq!(rbuf[n3 - 4], 7);
        assert_eq!(pool.len(), 2);

        let _ = tx.send(true);
        let _ = task.await;
    }
}
