// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

func same(t *testing.T, got, want []byte) bool {
	t.Helper()
	var a, b any
	if err := errors.Join(json.Unmarshal(got, &a), json.Unmarshal(want, &b)); err != nil {
		t.Fatal(err)
	}
	return reflect.DeepEqual(a, b)
}

// Each message as PROTOCOL.md has it, read and written again.
var extensionMessages = []string{
	`{"hello":{"protocol_version":1,"extension_version":"0.1.0"}}`,
	`{"tab_title":{"share_id":"s1","title":"Cart","origin":"https://shop.example"}}`,
	`{"tab_title":{"share_id":"s1","title":"","origin":""}}`,
	`{"open_device_access":{"share_id":"s1"}}`,
	`{"share":{"share_id":"s","target_origin":"https://shop.example"}}`,
	`{"session_ready":{"share_id":"s","session_generation":"18446744073709551615","target_origin":""}}`,
	`{"response":{"request_id":"r","session_generation":"7","action_ok":{"target_origin":"https://shop.example"}}}`,
	`{"response":{"session_generation":"7","error":{"code":"BROWSER_ERROR_CODE_CANCELLED"}}}`,
	`{"blocked":{"share_id":"s","block_id":"b","kind":"NAVIGATION","origin":"https://pay.example","url":"https://pay.example/?a=<1>&b"}}`,
	`{"block_gone":{"share_id":"s","block_id":"b"}}`,
	`{"file_request":{"transfer_id":"t","request_id":"r","session_generation":"7","file_id":"bf_7Q2","origin":"https://shop.example"}}`,
	`{"file_cancel":{"transfer_id":"t"}}`,
	`{"share_ended":{"share_id":"s","reason":"USER_STOPPED"}}`,
	`{"share_ended":{"share_id":"s","reason":"TAB_CLOSED"}}`,
	`{"share_ended":{"share_id":"s","reason":"HOST_ENDED"}}`,
	`{"share_ended":{"share_id":"s","reason":"FAILED"}}`,
}

var hostMessages = []string{
	`{"hello":{"protocol_version":1}}`,
	`{"tab_title_wanted":{}}`,
	`{"device_access_offered":{}}`,
	`{"session_start":{"share_id":"s","session_generation":"7","agent_name":"Ada","policy":{"capabilities":["BROWSER_CAPABILITY_CLICK"],"approved_origins":["https://shop.example"],"files":[{"file_id":"bf_7Q2","origins":["https://shop.example"]}]}}}`,
	`{"session_start":{"share_id":"s","session_generation":"7","policy":{}}}`,
	`{"policy":{"share_id":"s","policy":{}}}`,
	`{"policy":{"share_id":"s","policy":{"approved_origins":["https://shop.example"],"allow_any_origin":true}}}`,
	`{"request":{"request_id":"r","session_generation":"7","click":{"element_ref":"e1"}}}`,
	`{"decision":{"share_id":"s","block_id":"b","approved":false}}`,
	`{"file_chunk":{"transfer_id":"t","name":"a.txt","mime_type":"text/plain","total_bytes":3,"offset":1,"data":"aGk="}}`,
	`{"file_chunk":{"transfer_id":"t","name":"empty","total_bytes":0,"offset":0,"data":""}}`,
	`{"file_refused":{"transfer_id":"t","code":"BROWSER_ERROR_CODE_FILE_NOT_APPROVED"}}`,
	`{"file_refused":{"transfer_id":"t","code":"BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH"}}`,
	`{"session_end":{"share_id":"s","session_generation":"7"}}`,
	`{"share_end":{"share_id":"s"}}`,
}

func TestEveryMessageThereAndBack(t *testing.T) {
	for _, side := range []struct {
		decode   func([]byte) (Message, error)
		messages []string
	}{{DecodeExtension, extensionMessages}, {DecodeHost, hostMessages}} {
		for _, text := range side.messages {
			m, err := side.decode([]byte(text))
			if err != nil {
				t.Errorf("%s: %v", text, err)
				continue
			}
			if got, err := Encode(m); err != nil || !same(t, got, []byte(text)) {
				t.Errorf("%s\nis written as %s, %v", text, got, err)
			}
		}
	}
}

// The cases that the extension is tested with too.
func TestContractCases(t *testing.T) {
	b, err := os.ReadFile("../../../../extensions/chrome/test/fixtures/scope_browser_bridge_v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Requests []struct {
			ID   string
			Body json.RawMessage
		}
		Sessions []struct {
			ID    string
			Steps []struct{ Sends []json.RawMessage }
		}
	}
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	check := func(id, name string, body []byte, decode func([]byte) (Message, error)) {
		text := []byte(`{"` + name + `":` + string(body) + `}`)
		m, err := decode(text)
		if err != nil {
			t.Errorf("%s: %v", id, err)
			return
		}
		if got, err := Encode(m); err != nil || !same(t, got, text) {
			t.Errorf("%s: %s, %v", id, got, err)
		}
	}
	responses := 0
	for _, c := range cases.Requests {
		check(c.ID, "request", c.Body, DecodeHost)
	}
	for _, c := range cases.Sessions {
		for _, s := range c.Steps {
			for _, r := range s.Sends {
				responses++
				check(c.ID, "response", r, DecodeExtension)
			}
		}
	}
	if len(cases.Requests) == 0 || responses == 0 {
		t.Error("no cases")
	}
}

func TestRefusedMessages(t *testing.T) {
	const secret = "s3cret"
	for _, text := range []string{
		``, `null`, `[]`, `"hello"`, `{}`, `{"hello"`,
		`{"cdp":{"method":"Page.navigate"}}`,
		`{"request":{"request_id":"r","session_generation":"7","snapshot":{}}}`, // the host's
		`{"block_gone":{"share_id":"s","block_id":"b"},"file_cancel":{"transfer_id":"t"}}`,
		`{"file_cancel":{"transfer_id":"t"}}{}`,
		`{"file_cancel":{"transfer_id":"t"},"file_cancel":{"transfer_id":"u"}}`,
		`{"file_cancel":{"transfer_id":"t","transfer_id":"u"}}`,
		`{"file_cancel":{"transfer_id":"t","path":"` + secret + `"}}`,
		`{"file_cancel":{"Transfer_ID":"t"}}`,
		`{"File_Cancel":{"transfer_id":"t"}}`,
		`{"file_cancel":{"transfer_id":""}}`,
		`{"file_cancel":{"transfer_id":null}}`,
		`{"file_cancel":{"transfer_id":7}}`,
		`{"file_cancel":{"transfer_id":"` + strings.Repeat("x", 129) + `"}}`,
		`{"file_cancel":null}`, `{"file_cancel":[]}`, `{"file_cancel":{}}`,
		"{\"file_cancel\":{\"transfer_id\":\"\xff\"}}",
		`{"share":{"share_id":"s","target_origin":"https://shop.example","tab_id":4}}`,
		`{"share":{"share_id":"s","target_origin":"https://shop.example/"}}`,
		`{"share":{"share_id":"s","target_origin":""}}`,
		`{"session_ready":{"share_id":"s","session_generation":"7"}}`,
		`{"session_ready":{"share_id":"s","session_generation":7,"target_origin":""}}`,
		`{"session_ready":{"share_id":"s","session_generation":"0","target_origin":""}}`,
		`{"session_ready":{"share_id":"s","session_generation":"07","target_origin":""}}`,
		`{"session_ready":{"share_id":"s","session_generation":"18446744073709551616","target_origin":""}}`,
		`{"blocked":{"share_id":"s","block_id":"b","kind":"IFRAME","origin":"https://a.example","url":""}}`,
		`{"share_ended":{"share_id":"s","reason":"DISCONNECTED"}}`,
		`{"share_files":{"share_id":""}}`, `{"share_files":{"share_id":"s","path":"` + secret + `"}}`,
		`{"file_received":{"transfer_id":"t","offset":-1}}`, `{"file_received":{"transfer_id":"t","offset":"1"}}`,
		`{"response":{"request_id":"r","session_generation":"7"}}`,
		`{"response":{"request_id":"r","action_ok":{}}}`,
		`{"response":{"session_generation":"7","action_ok":{}}}`,
		`{"response":{"requestId":"r","session_generation":"7","action_ok":{}}}`,
		`{"response":{"request_id":"r","session_generation":"7","action_ok":{"cookies":"` + secret + `"}}}`,
		`{"response":{"request_id":"r","session_generation":"7","action_ok":{},"error":{}}}`,
		`{"response":` + strings.Repeat(`{"a":`, 40) + `1` + strings.Repeat(`}`, 41),
	} {
		m, err := DecodeExtension([]byte(text))
		if !errors.Is(err, ErrProtocol) {
			t.Errorf("%.120s: %v, %v", text, m, err)
		} else if strings.Contains(err.Error(), secret) {
			t.Errorf("the error repeats the message: %v", err)
		}
	}
	for _, text := range []string{
		`{"share":{"share_id":"s","target_origin":"https://shop.example"}}`, // the extension's
		`{"request":{"request_id":"r","session_generation":"7","cdp":{"method":"Runtime.evaluate"}}}`,
		`{"request":{"request_id":"r","session_generation":"7","click":{"element_ref":"e1","tab_id":3}}}`,
		`{"request":{"request_id":"r","session_generation":"7","upload_approved_file":{"element_ref":"e1","path":"/etc/passwd"}}}`,
		`{"decision":{"share_id":"s","block_id":"b"}}`,
		`{"policy":{"share_id":"s","policy":{"capabilities":["BROWSER_CAPABILITY_EVALUATE"]}}}`,
		`{"policy":{"share_id":"s","policy":{"capabilities":["BROWSER_CAPABILITY_UNSPECIFIED"]}}}`,
		`{"policy":{"share_id":"s","policy":{"capabilities":["BROWSER_CAPABILITY_CLICK","BROWSER_CAPABILITY_CLICK"]}}}`,
		`{"policy":{"share_id":"s","policy":{"approved_origins":["*"]}}}`,
		`{"policy":{"share_id":"s","policy":{"allow_any_origin":"true"}}}`,
		`{"policy":{"share_id":"s","policy":{"files":[{"file_id":"f","path":"/x","origins":["https://a.example"]}]}}}`,
		`{"file_chunk":{"transfer_id":"t","name":"../a","total_bytes":0,"offset":0,"data":""}}`,
		`{"file_chunk":{"transfer_id":"t","name":"a","total_bytes":1,"offset":1,"data":"aGk="}}`,
		`{"file_refused":{"transfer_id":"t","code":"BROWSER_ERROR_CODE_TIMEOUT"}}`,
		`{"session_start":{"share_id":"s","session_generation":"7","agent_name":"` + strings.Repeat("x", 201) + `","policy":{}}}`,
	} {
		if m, err := DecodeHost([]byte(text)); !errors.Is(err, ErrProtocol) {
			t.Errorf("%.120s: %v, %v", text, m, err)
		}
	}
}

// A page can have such text, and must not end the connection with it.
func TestHalfASurrogatePairFromThePage(t *testing.T) {
	m, err := DecodeExtension([]byte(`{"response":{"request_id":"r","session_generation":"7","snapshot":{"title":"a\ud800b \ud83d\ude00"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := m.(*Response).GetSnapshot().GetTitle(); got != "a\ufffdb 😀" {
		t.Errorf("%q", got)
	}
}

func TestEncodeRefusesUnknownFieldsOfTheAgent(t *testing.T) {
	r := &wire.BrowserRequest{RequestId: "r", SessionGeneration: 7}
	r.ProtoReflect().SetUnknown([]byte{0xf8, 0x07, 0x01}) // field 127
	if b, err := Encode(&Request{r}); !errors.Is(err, ErrProtocol) {
		t.Errorf("%s, %v", b, err)
	}
}

func TestIsOrigin(t *testing.T) {
	for _, s := range []string{"https://shop.example", "http://localhost:3000", "https://shop.example:8443", "http://127.0.0.1", "http://[::1]:8080",
		"http://[::ffff:102:304]", "https://xn--bcher-kva.example", "https://a_b.example", "http://shop.example:443"} {
		if !isOrigin(s) {
			t.Errorf("%s is one", s)
		}
	}
	for _, s := range []string{"", "null", "*", "https://", "https://*.example/", "shop.example", "HTTPS://shop.example", "https://Shop.example",
		"https://shop.example/", "https://shop.example?", "https://shop.example#", "https://shop.example:443", "http://shop.example:80",
		"https://shop.example:", "https://shop.example:0443", "https://shop.example:65536", "https://u@shop.example", "https://bücher.example",
		"file:///etc", "chrome://settings", "data:text/html,x", "http://127.1", "http://0x7f.0.0.1.", "http://1", "http://[::0:1]", "http://[::ffff:1.2.3.4]",
		"http://[::1", "https://a b", "https://a\n"} {
		if isOrigin(s) {
			t.Errorf("%q is none", s)
		}
	}
}

// Both ends must read what the other one writes, also with files for every website.
func TestFilePolicyOnTheWire(t *testing.T) {
	p := &PolicyChange{ShareID: "s", Policy: Policy{Capabilities: Capabilities{}, ApprovedOrigins: []string{shop}, Files: []ApprovedFile{
		{FileID: "bfile_1", Origins: []string{shop}}, {FileID: "bfolder_1", Origins: []string{}, Folder: true, AllowAnyOrigin: true}}}}
	b, err := Encode(p)
	if err != nil {
		t.Fatal(err)
	}
	const want = `"files":[{"file_id":"bfile_1","origins":["https://shop.example"]},{"file_id":"bfolder_1","origins":[],"folder":true,"allow_any_origin":true}]`
	if !strings.Contains(string(b), want) {
		t.Errorf("%s", b)
	}
	folder := p.Policy.Files[1]
	for id, covered := range map[string]bool{"bfolder_1.a": true, "bfolder_1": false, "bfolder_1.": false, "bfolder_12.a": false, "bfile_1": false} {
		if folder.covers(id) != covered {
			t.Errorf("%s covered: %v", id, !covered)
		}
	}
}

func TestPolicyApproves(t *testing.T) {
	listed, every := Policy{ApprovedOrigins: []string{shop}}, Policy{AllowAnyOrigin: true}
	for _, o := range []string{shop, pay, "http://192.168.1.4:8080"} {
		if listed.approves(o) != (o == shop) || !every.approves(o) {
			t.Errorf("%s: %v with a list, %v with every website", o, listed.approves(o), every.approves(o))
		}
	}
	for _, o := range []string{"", "null", "file:///etc/passwd", "file://", "chrome://settings", "javascript:alert(1)", "data:text/html,x", "https://u:p@shop.example"} {
		if listed.approves(o) || every.approves(o) {
			t.Errorf("%q is approved", o)
		}
	}
}
