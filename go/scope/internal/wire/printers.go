// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"errors"
	"path"
	"regexp"
	"strings"

	replicatorv1 "github.com/Work-Fort/Proto/gen/go/workfort/replicator/v1"
	protowire "github.com/Work-Fort/Proto/wire"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// The printer bridge's side of Replicator (workfort.replicator.v1, bridge.proto). The
// printer's driver speaks these messages too.
type (
	PrinterLink      = replicatorv1.BridgeLinkUpdate
	PrinterTelemetry = replicatorv1.BridgeTelemetry
	PrinterCommand   = replicatorv1.BridgeCommand
	PrinterUpload    = replicatorv1.BridgeUploadCommand
	PrinterStart     = replicatorv1.BridgeStartCommand
	PrinterReply     = replicatorv1.BridgeCommandReply
)

// PrinterLinkUp: the driver has a connection to the printer.
func PrinterLinkUp(l *PrinterLink) bool {
	return l.GetLink().GetPhase() == replicatorv1.LinkPhase_LINK_PHASE_UP
}

// PrinterModeOff: the user allows control, which the printer refuses as its Developer Mode
// is off.
func PrinterModeOff(l *PrinterLink) bool {
	return l.GetControlAvailability() == replicatorv1.PrinterControlAvailability_PRINTER_CONTROL_AVAILABILITY_DEVELOPER_MODE_OFF
}

// PrinterLinkWith is the driver's l for Replicator, with what the user allows. The two never
// contradict each other: a printer that is only watched has no other availability.
func PrinterLinkWith(l *PrinterLink, allowControl bool) *PrinterLink {
	out := &PrinterLink{LocalLinkGen: l.GetLocalLinkGen(), Link: l.GetLink(), AllowControl: allowControl, ControlAvailability: l.GetControlAvailability()}
	if !allowControl {
		out.ControlAvailability = replicatorv1.PrinterControlAvailability_PRINTER_CONTROL_AVAILABILITY_WATCH_ONLY
	}
	return out
}

// PrinterDriver is the kind of a printer, to Replicator.
type PrinterDriver = replicatorv1.PrinterDriver

const (
	PrinterElegooCC2 = replicatorv1.PrinterDriver_PRINTER_DRIVER_ELEGOO_CC2
	PrinterBambuLab  = replicatorv1.PrinterDriver_PRINTER_DRIVER_BAMBU_LAN
)

// PrinterHello registers a printer. It has no field for an address, a serial number or an
// access code, as the contract has none.
type PrinterHello struct {
	ID, Name     string
	Driver       PrinterDriver
	AllowControl bool
	LocalLinkGen uint64
}

func (h PrinterHello) Frame() ([]byte, error) {
	return protowire.Marshal(&replicatorv1.BridgeClientFrame{Payload: &replicatorv1.BridgeClientFrame_Hello{Hello: &replicatorv1.BridgeHello{
		PrinterId: h.ID, DisplayName: h.Name, Driver: h.Driver, AllowControl: h.AllowControl, LocalLinkGen: h.LocalLinkGen,
	}}})
}

func PrinterLinkFrame(l *PrinterLink) ([]byte, error) {
	return protowire.Marshal(&replicatorv1.BridgeClientFrame{Payload: &replicatorv1.BridgeClientFrame_LinkUpdate{LinkUpdate: l}})
}

func PrinterTelemetryFrame(t *PrinterTelemetry) ([]byte, error) {
	return protowire.Marshal(&replicatorv1.BridgeClientFrame{Payload: &replicatorv1.BridgeClientFrame_Telemetry{Telemetry: t}})
}

func PrinterReplyFrame(r *PrinterReply) ([]byte, error) {
	return protowire.Marshal(&replicatorv1.BridgeClientFrame{Payload: &replicatorv1.BridgeClientFrame_CommandReply{CommandReply: r}})
}

func PrinterHeartbeatFrame(localLinkGen uint64) ([]byte, error) {
	return protowire.Marshal(&replicatorv1.BridgeClientFrame{Payload: &replicatorv1.BridgeClientFrame_Heartbeat{Heartbeat: &replicatorv1.BridgeHeartbeat{LocalLinkGen: localLinkGen}}})
}

// printerJobID is what Replicator takes as a printer's own ID of a print.
var printerJobID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// CleanPrinterTelemetry leaves out of t, which it changes, what came from the printer and
// has a secret in it: a name for people also when it only looks like that. It leaves out
// the folder of the file that is printed, too.
func CleanPrinterTelemetry(t *PrinterTelemetry, secret, looksLikeOne func(string) bool) {
	if p := t.GetTelemetry().GetProgress(); p != nil {
		p.JobName = path.Base(strings.ReplaceAll("/"+p.JobName, `\`, "/"))
		if p.JobName == "/" || secret(p.JobName) || looksLikeOne(p.JobName) {
			p.JobName = ""
		}
	}
	if o := t.GetObservation(); o != nil && (!printerJobID.MatchString(o.PrinterJobUuid) || secret(o.PrinterJobUuid)) {
		o.PrinterJobUuid = ""
	}
}

// PrinterNews is how much one report says that the last one sent did not.
type PrinterNews int

const (
	PrinterSame    PrinterNews = iota // nothing
	PrinterDisplay                    // numbers and names for people
	PrinterState                      // what Replicator decides by
)

func NewsOfPrinter(before, now *PrinterTelemetry) PrinterNews {
	switch {
	case before.GetLocalLinkGen() != now.GetLocalLinkGen(), before.GetTelemetry().GetState() != now.GetTelemetry().GetState(),
		!proto.Equal(before.GetObservation(), now.GetObservation()):
		return PrinterState
	case !proto.Equal(before.GetTelemetry(), now.GetTelemetry()):
		return PrinterDisplay
	}
	return PrinterSame
}

// PrinterFrame is a message from Replicator: Welcome, Command or neither, as for the
// answer to a heartbeat and for what a later version may say.
type PrinterFrame struct {
	// Session is set for a welcome.
	Session, PrinterID string
	Command            *PrinterCommand
	// Unknown: the command has a verb or a field that this version doesn't know, so it
	// must not run.
	Unknown bool
}

var errPrinterFrame = errors.New("the 3D printer service sent a message that can't be read")

// ReadPrinterFrame's errors say nothing of what was in the message, which can have a
// signed link.
func ReadPrinterFrame(b []byte) (PrinterFrame, error) {
	var out PrinterFrame
	f := &replicatorv1.BridgeServerFrame{}
	strict := protojson.Unmarshal(b, f)
	if strict != nil {
		f = &replicatorv1.BridgeServerFrame{}
		if protowire.Unmarshal(b, f) != nil {
			return out, errPrinterFrame
		}
	}
	switch {
	case f.GetWelcome() != nil:
		out.Session, out.PrinterID = f.GetWelcome().GetWsSessionId(), f.GetWelcome().GetPrinterId()
		if out.Session == "" {
			return out, errPrinterFrame
		}
	case f.GetCommand() != nil:
		out.Command = f.GetCommand()
		out.Unknown = strict != nil || out.Command.GetVerb() == nil
	}
	return out, nil
}

// NotSentReason is why nothing was written to the printer.
type NotSentReason = replicatorv1.BridgeNotSentReason

const (
	NotSentOther        = replicatorv1.BridgeNotSentReason_BRIDGE_NOT_SENT_REASON_UNSPECIFIED
	NotSentGeneration   = replicatorv1.BridgeNotSentReason_BRIDGE_NOT_SENT_REASON_GENERATION_MISMATCH
	NotSentReadOnly     = replicatorv1.BridgeNotSentReason_BRIDGE_NOT_SENT_REASON_READ_ONLY
	NotSentDisconnected = replicatorv1.BridgeNotSentReason_BRIDGE_NOT_SENT_REASON_DISCONNECTED
	NotSentUntrusted    = replicatorv1.BridgeNotSentReason_BRIDGE_NOT_SENT_REASON_UNTRUSTED_STORAGE
)

// PrinterNotSent answers a command of which nothing was ever written to the printer.
func PrinterNotSent(commandID string, why NotSentReason, code string) *PrinterReply {
	return &PrinterReply{CommandId: commandID, Outcome: replicatorv1.BridgeCommandOutcome_BRIDGE_COMMAND_OUTCOME_NOT_SENT, NotSentReason: why, ErrorCode: code}
}
