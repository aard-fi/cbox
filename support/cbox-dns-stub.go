// In-box DNS stub for cbox containers.
//
// Listens on 127.0.0.1:53 (UDP and TCP), forwards each query as DNS-over-TCP
// (2-byte length framing) to the host-side cbox-dns-proxy via the cbox relay
// gateway:<port>.  Static binary built for linux/arm64; no python needed in
// the box.
package main

import (
	"encoding/binary"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"sync"
	"time"
)

const upstreamTimeout = 15 * time.Second

var (
	logMu       sync.Mutex
	lastLogTime time.Time
)

func logLimited(format string, args ...any) {
	logMu.Lock()
	now := time.Now()
	if now.Sub(lastLogTime) < 5*time.Second {
		logMu.Unlock()
		return
	}
	lastLogTime = now
	logMu.Unlock()
	log.Printf(format, args...)
}

type forwarder struct {
	gateway string
	port    int
}

func (f *forwarder) query(q []byte) []byte {
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", f.gateway, f.port), upstreamTimeout)
	if err != nil {
		logLimited("connect %s:%d: %v", f.gateway, f.port, err)
		return servfail(q)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(upstreamTimeout))
	var hdr [2]byte
	binary.BigEndian.PutUint16(hdr[:], uint16(len(q)))
	if _, err := conn.Write(append(hdr[:], q...)); err != nil {
		logLimited("relay write: %v", err)
		return servfail(q)
	}
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		logLimited("relay length: %v", err)
		return servfail(q)
	}
	n := int(binary.BigEndian.Uint16(hdr[:]))
	resp := make([]byte, n)
	if _, err := io.ReadFull(conn, resp); err != nil {
		logLimited("relay body: %v", err)
		return servfail(q)
	}
	return resp
}

func questionEnd(pkt []byte) (int, bool) {
	if len(pkt) < 12 {
		return 0, false
	}
	if binary.BigEndian.Uint16(pkt[4:6]) != 1 {
		return 0, false
	}
	i := 12
	for i < len(pkt) {
		l := int(pkt[i])
		i++
		if l == 0 {
			if i+4 > len(pkt) {
				return 0, false
			}
			return i + 4, true
		}
		if l&0xC0 != 0 || i+l > len(pkt) {
			return 0, false
		}
		i += l
	}
	return 0, false
}

func servfail(q []byte) []byte {
	end, ok := questionEnd(q)
	if !ok {
		return nil
	}
	r := make([]byte, end)
	copy(r, q[:end])
	r[2] = (q[2] & 0x79) | 0x80
	r[3] = 0x82 // RA + SERVFAIL
	copy(r[6:12], []byte{0, 0, 0, 0, 0, 0})
	return r
}

func main() {
	gateway := flag.String("gateway", "", "host gateway address")
	port := flag.Int("port", 5354, "host relay port")
	listen := flag.String("listen", "127.0.0.1", "listen address")
	listenPort := flag.Int("listen-port", 53, "listen port")
	probe := flag.Bool("probe", false, "check listener TCP reachability and exit")
	flag.Parse()

	addr := net.JoinHostPort(*listen, fmt.Sprintf("%d", *listenPort))
	if *probe {
		conn, err := net.DialTimeout("tcp", addr, time.Second)
		if err != nil {
			fmt.Fprintf(os.Stderr, "probe %s: %v\n", addr, err)
			os.Exit(1)
		}
		_ = conn.Close()
		return
	}
	if *gateway == "" {
		log.Fatal("--gateway is required")
	}

	udpAddr, err := net.ResolveUDPAddr("udp", addr)
	if err != nil {
		log.Fatalf("resolve udp %s: %v", addr, err)
	}
	udpConn, err := net.ListenUDP("udp", udpAddr)
	if err != nil {
		log.Fatalf("listen udp %s: %v", addr, err)
	}
	tcpAddr, err := net.ResolveTCPAddr("tcp", addr)
	if err != nil {
		log.Fatalf("resolve tcp %s: %v", addr, err)
	}
	tcpLn, err := net.ListenTCP("tcp", tcpAddr)
	if err != nil {
		log.Fatalf("listen tcp %s: %v", addr, err)
	}

	fwd := &forwarder{gateway: *gateway, port: *port}
	fmt.Fprintf(os.Stdout, "dns-stub listening on %s (udp+tcp) -> %s:%d (tcp)\n", addr, fwd.gateway, fwd.port)

	go func() {
		buf := make([]byte, 65535)
		for {
			n, peer, err := udpConn.ReadFromUDP(buf)
			if err != nil {
				log.Printf("udp read: %v", err)
				continue
			}
			q := append([]byte(nil), buf[:n]...)
			go func(q []byte, peer *net.UDPAddr) {
				if resp := fwd.query(q); resp != nil {
					_, _ = udpConn.WriteToUDP(resp, peer)
				}
			}(q, peer)
		}
	}()

	for {
		conn, err := tcpLn.AcceptTCP()
		if err != nil {
			log.Printf("tcp accept: %v", err)
			continue
		}
		go handleTCP(conn, fwd)
	}
}

func handleTCP(conn *net.TCPConn, fwd *forwarder) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	var hdr [2]byte
	for {
		if _, err := io.ReadFull(conn, hdr[:]); err != nil {
			return
		}
		q := make([]byte, int(binary.BigEndian.Uint16(hdr[:])))
		if _, err := io.ReadFull(conn, q); err != nil {
			return
		}
		resp := fwd.query(q)
		if resp == nil {
			return
		}
		binary.BigEndian.PutUint16(hdr[:], uint16(len(resp)))
		if _, err := conn.Write(append(hdr[:], resp...)); err != nil {
			return
		}
	}
}
