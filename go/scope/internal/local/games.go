// SPDX-License-Identifier: Apache-2.0

package local

import (
	"fmt"
	"net"
	"slices"
	"strconv"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

// Pylon serves games on a listener of its own, at
// http://<label>.localhost:<game port>. The host side of that port is chosen
// once and saved, because a game's address, and with it what the browser stores
// for the game, contains it. Sign-in and the API stay on 127.0.0.1.

const (
	// The first releases that open games on a single computer: Pylon with browser
	// checks a program can read, Combine with the app-gateway role.
	minPylon   = "0.39.0"
	minCombine = "0.54.0"

	// gameContainerPort is Pylon's port for games, inside its container.
	gameContainerPort uint16 = 17000
)

// loopback says which loopback addresses and ports of this computer are usable.
type loopback interface {
	// hasIPv6: whether this computer has ::1. Without it no browser tries it either.
	hasIPv6() bool
	// isFree: whether nothing listens on port, on any loopback address.
	isFree(port uint16) bool
}

type systemLoopback struct{}

func canListen(ip string, port uint16) bool {
	l, err := net.Listen("tcp", net.JoinHostPort(ip, strconv.Itoa(int(port))))
	if err != nil {
		return false
	}
	l.Close()
	return true
}

func (systemLoopback) hasIPv6() bool { return canListen("::1", 0) }

func (s systemLoopback) isFree(port uint16) bool {
	return stack.LoopbackPortFree(port) && (!s.hasIPv6() || canListen("::1", port))
}

// gamePort is how the game port is published.
type gamePort struct {
	port uint16
	ipv6 bool
}

// publish gives both loopback addresses: browsers try ::1 first, where another
// program could otherwise answer in Pylon's place.
func (g gamePort) publish() []stack.PortPublish {
	ips := []string{"127.0.0.1"}
	if g.ipv6 {
		ips = append(ips, "::1")
	}
	var out []stack.PortPublish
	for _, ip := range ips {
		out = append(out, stack.PortPublish{ContainerPort: gameContainerPort, HostIP: ip, HostPort: g.port})
	}
	return out
}

// publishedGamePort is the game port that spec publishes, if any.
func publishedGamePort(spec *stack.ContainerSpec) (uint16, bool) {
	if spec.Name != "workfort-pylon" {
		return 0, false
	}
	for _, p := range spec.Ports {
		if p.ContainerPort == gameContainerPort {
			return p.HostPort, true
		}
	}
	return 0, false
}

// GamesSupported: whether the Pylon and Combine of m can open games on this computer.
func GamesSupported(m *stack.Manifest) bool {
	atLeast := func(name, min string) bool {
		s := m.Service(name)
		if s == nil {
			return false
		}
		have, ok := stack.ParseVersion(stack.ImageVersion(s.Image))
		want, _ := stack.ParseVersion(min)
		return ok && have.Compare(want) >= 0
	}
	return atLeast("pylon", minPylon) && atLeast("combine", minCombine)
}

// chooseGamePort picks the last free port of the install's own port block that
// no service uses. Other programs already keep clear of the block.
func chooseGamePort(m *stack.Manifest, base uint16, net loopback) (uint16, error) {
	var used []uint16
	for _, s := range m.Services {
		for _, p := range s.Ports {
			used = append(used, p.HostOffset)
		}
	}
	for o := int(m.PortBlock.Size) - 1; o >= 0; o-- {
		port := int(base) + o
		if slices.Contains(used, uint16(o)) || port > 65535 || slices.Contains(m.PortBlock.Reserved, uint16(port)) {
			continue
		}
		if net.isFree(uint16(port)) {
			return uint16(port), nil
		}
	}
	return 0, fmt.Errorf("Local WorkFort needs a port for games, but other programs use all of the ports "+
		"it keeps for that (%d–%d). Close them, then try again.", base, min(int(base)+int(m.PortBlock.Size)-1, 65535))
}

func gamePortTaken(port uint16) error {
	return fmt.Errorf("Port %d, which Local WorkFort uses for games, is in use by another program. "+
		"Close that program, then try again.", port)
}
