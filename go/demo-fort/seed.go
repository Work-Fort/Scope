// SPDX-License-Identifier: Apache-2.0

package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Everything here is made up. Larkspur Outfitters doesn't exist, and nothing
// comes from a real fort. Keep it so: these texts go on Google Play.
const fortName = "Larkspur Outfitters"

// person is someone in the fort. kind is "user" or "agent".
type person struct{ username, name, kind string }

func (p person) sub() string { return "demo-" + p.username }

var (
	owner = person{"maya", "Maya Chen", "user"}
	sam   = person{"sam", "Sam Ortiz", "user"}
	priya = person{"priya", "Priya Nair", "user"}
	web   = person{"web-agent", "Web Agent", "agent"}
	docs  = person{"docs-agent", "Docs Agent", "agent"}
	qa    = person{"qa-agent", "QA Agent", "agent"}

	people = []person{owner, sam, priya, web, docs, qa}
)

type message struct {
	from      person
	body      string
	reactions map[string][]person
}

type channel struct {
	name     string
	messages []message
}

var channels = []channel{
	{"general", []message{
		{sam, "Morning all! The spring catalog photos are in the shared folder.", map[string][]person{"🎉": {owner, priya}}},
		{priya, "They look great. The ridge tent on the cover is my favorite.", nil},
		{docs, "I drafted captions for all 24 photos. They're ready for a read-through in #website.", map[string][]person{"👍": {sam}}},
		{owner, "Thanks, everyone. Launch is on track for Thursday.", map[string][]person{"🚀": {sam, priya}}},
	}},
	{"support", []message{
		{priya, "Two customers asked whether the Alder pack fits under an airplane seat.", nil},
		{docs, "It does: 45 × 30 × 18 cm when it isn't overfilled. I added that to the size guide.", map[string][]person{"🙏": {priya}}},
		{priya, "Perfect, I'll send them the link.", nil},
	}},
	{"website", []message{
		{owner, "@web-agent how is the new product page coming along?", nil},
		{web, "The page is ready for review. What changed:\n\n- Photos load **38% faster** on phones\n- The size guide opens without leaving the page\n- The cart keeps its items after signing in", map[string][]person{"🔥": {owner, sam}}},
		{qa, "I ran the checkout tests on the new page:\n\n| Test | Result |\n|---|---|\n| Add to cart | ✅ Passed |\n| Discount code | ✅ Passed |\n| Pay by card | ✅ Passed |", map[string][]person{"👍": {owner}}},
		{sam, "Tried it on my phone. The photo gallery feels so much smoother now.", nil},
		{owner, "Lovely work. Let's get this out today.", map[string][]person{"🚀": {web, qa}}},
	}},
}

// live are messages that arrive while the fort runs, one for each Enter, to show
// a notification. They mention the owner, so they always notify.
var live = []message{
	{web, "@maya the product page is live. The first orders are coming in!", nil},
	{qa, "@maya I checked the live page on five phones. Everything works.", nil},
	{docs, "@maya the size guide is updated. Could you take a look?", nil},
}

// question is asked in #website after its messages.
const question = "The product page passed all tests. Publish it now?"

type item struct {
	title, description, priority string
	assignee                     person
	tags                         []string
	steps                        int // how far it has moved on the board
	comments                     []message
}

var board = []item{
	{"Publish the new product page", "The page is built and tested. It needs one approval before it goes live.\n\n- [x] Photos sized for phones\n- [x] Checkout tests\n- [ ] Approval", "high", owner, []string{"website"}, 2,
		[]message{{web, "Ready for approval. The preview matches the design.", nil}, {qa, "All checkout tests passed.", nil}}},
	{"Write captions for the spring catalog", "One or two sentences for each of the 24 photos.", "normal", owner, []string{"catalog"}, 2,
		[]message{{docs, "All 24 captions are drafted.", nil}}},
	{"Keep the cart after signing in", "Items put in the cart before signing in must still be there afterwards.", "high", web, []string{"website"}, 1,
		[]message{{web, "The cart now moves to the account at sign-in. Writing tests next.", nil}}},
	{"Test checkout with a screen reader", "Go through checkout on Android with TalkBack and note what isn't read out.", "normal", qa, []string{"accessibility"}, 1, nil},
	{"Add a gift card option", "Let customers buy a gift card and send it by email.", "normal", web, []string{"website"}, 0, nil},
	{"Plan the autumn photo shoot", "Pick a date, a place, and the ten products to show.", "low", sam, []string{"catalog"}, 0, nil},
	{"Translate the size guide to Spanish", "Two pages. Keep the measurements in centimeters.", "normal", docs, []string{"docs"}, 0, nil},
	{"Speed up product photos on phones", "Serve a smaller photo to small screens.", "high", web, []string{"website"}, 3, nil},
	{"Update the returns page", "Say that returns are free for 60 days.", "normal", docs, []string{"docs"}, 3, nil},
}

// account is a plan whose use Supply Depot shows. The percentages are of its windows.
type account struct {
	provider, name string
	models         []model
	windows        []window
}
type model struct{ name, family string }
type window struct {
	id     string
	used   float64
	resets time.Duration
}

var accounts = []account{
	{"claude", "studio", []model{{"claude-opus-5-6", "opus"}, {"claude-sonnet-5-6", "sonnet"}},
		[]window{{"weekly", 42, 76 * time.Hour}, {"session", 28, 3 * time.Hour}}},
	{"claude", "support", []model{{"claude-haiku-5-5", "haiku"}, {"claude-sonnet-5-6", "sonnet"}},
		[]window{{"weekly", 71, 31 * time.Hour}, {"session", 55, 2 * time.Hour}}},
	{"claude", "catalog", []model{{"claude-sonnet-5-6", "sonnet"}},
		[]window{{"weekly", 18, 120 * time.Hour}, {"session", 9, 4 * time.Hour}}},
}

// usage is a week of the accounts' made-up use, up to now, as a machine reports it.
// The same now gives the same usage.
func usage(now time.Time) map[string]any {
	var messages, readings []any
	agents, teams := []person{web, docs, qa}, []string{"shop", "shop", "support"}
	for i, a := range accounts {
		for hour := range 7 * 24 {
			at := now.Add(-time.Duration(hour)*time.Hour - 7*time.Minute)
			// Busy days, quiet nights.
			busy := int64(1 + (hour*7+i*5)%6)
			if h := at.Hour(); h < 7 || h > 20 {
				if hour%4 != 0 {
					continue
				}
				busy = 1
			}
			m := a.models[hour%len(a.models)]
			agent := agents[(hour+i)%len(agents)]
			messages = append(messages, map[string]any{
				"provider": a.provider, "account": a.name, "id": fmt.Sprintf("demo-%s-%s-%d", a.provider, a.name, hour), "ts": at.UnixMilli(),
				"project": "website", "session": fmt.Sprintf("demo-%d-%d", i, hour/6), "model": m.name, "family": m.family,
				"input": 3_000 * busy, "output": 2_100 * busy, "cr": 48_000 * busy, "cw5m": 5_200 * busy, "cw1h": 0,
				"attribution": map[string]any{"agent_id": agent.username, "runtime": "adjutant-acp", "flow_team_id": teams[(hour+i)%len(teams)]},
			})
		}
		for _, w := range a.windows {
			readings = append(readings, map[string]any{"provider": a.provider, "account": a.name, "ts": now.UnixMilli(), "source": "demo",
				"window": w.id, "percent": w.used, "resets_at": now.Add(w.resets).UnixMilli()})
		}
	}
	// Supply Depot takes readings only under the name of whoever sends them.
	return map[string]any{"machine": owner.sub(), "messages": messages, "readings": readings}
}

func (f *fort) seed(ctx context.Context, now time.Time) error {
	for _, step := range []func(context.Context, time.Time) error{f.seedPylon, f.seedChat, f.seedTeam, f.seedBoard, f.seedUsage} {
		if err := step(ctx, now); err != nil {
			return err
		}
	}
	return nil
}

func (f *fort) seedPylon(ctx context.Context, _ time.Time) error {
	for _, s := range services[1:] {
		err := f.send(ctx, "pylon", owner, "POST", "/api/admin/services",
			map[string]any{"name": s.name, "url": f.address(s.offset), "probe_url": f.direct(s.offset), "health_path": "/ui/health"}, nil)
		if err != nil {
			return err
		}
	}
	return nil
}

func (f *fort) seedChat(ctx context.Context, _ time.Time) error {
	for _, p := range people {
		// Sharkfin knows a person from their first request on.
		if err := f.send(ctx, "sharkfin", p, "GET", "/api/v1/auth/session", nil, nil); err != nil {
			return err
		}
	}
	var have []struct{ Name string }
	if err := f.send(ctx, "sharkfin", owner, "GET", "/api/v1/channels", nil, &have); err != nil {
		return err
	}
	for _, c := range channels {
		if !slices.ContainsFunc(have, func(h struct{ Name string }) bool { return h.Name == c.name }) {
			if err := f.send(ctx, "sharkfin", owner, "POST", "/api/v1/channels", map[string]any{"name": c.name, "public": true}, nil); err != nil {
				return err
			}
		}
		at := "/api/v1/channels/" + c.name
		for _, p := range people {
			if err := f.send(ctx, "sharkfin", p, "POST", at+"/join", map[string]any{}, nil); err != nil {
				return err
			}
		}
		for _, m := range c.messages {
			var sent struct{ Seq json.Number }
			if err := f.send(ctx, "sharkfin", m.from, "POST", at+"/messages", map[string]any{"body": m.body}, &sent); err != nil {
				return err
			}
			for emoji, from := range m.reactions {
				for _, p := range from {
					if err := f.send(ctx, "sharkfin", p, "PUT", at+"/messages/"+sent.Seq.String()+"/reactions/"+url.PathEscape(emoji), nil, nil); err != nil {
						return err
					}
				}
			}
		}
	}
	if err := f.seedFile(ctx); err != nil {
		return err
	}
	return f.send(ctx, "sharkfin", web, "POST", "/api/v1/channels/website/ask", map[string]any{"question": question, "for": []string{owner.username},
		"options": []any{map[string]string{"id": "A", "label": "Publish now"}, map[string]string{"id": "B", "label": "Wait until Thursday"}}}, nil)
}

// seedFile posts a file that is large enough to see its download run.
func (f *fort) seedFile(ctx context.Context) error {
	b, err := photos(8)
	if err != nil {
		return err
	}
	var file struct{ Attachment struct{ ID string } }
	if err := f.upload(ctx, sam, "general", "spring-catalog-photos.zip", b, &file); err != nil {
		return err
	}
	return f.send(ctx, "sharkfin", sam, "POST", "/api/v1/channels/general/messages",
		map[string]any{"body": "Here are the full-size photos for print.", "attachment_ids": []string{file.Attachment.ID}}, nil)
}

// photos is a ZIP file of n made-up pictures of about 6 MB each: colored noise,
// which can't be compressed.
func photos(n int) ([]byte, error) {
	var out bytes.Buffer
	z := zip.NewWriter(&out)
	for i := range n {
		img := image.NewNRGBA(image.Rect(0, 0, 1600, 1200))
		rand.NewChaCha8([32]byte{byte(i)}).Read(img.Pix)
		for p := 3; p < len(img.Pix); p += 4 {
			img.Pix[p] = 255
		}
		w, err := z.CreateHeader(&zip.FileHeader{Name: fmt.Sprintf("photo-%02d.png", i+1), Method: zip.Store})
		if err != nil {
			return nil, err
		}
		if err := (&png.Encoder{CompressionLevel: png.NoCompression}).Encode(w, img); err != nil {
			return nil, err
		}
	}
	err := z.Close()
	return out.Bytes(), err
}

func (f *fort) seedBoard(ctx context.Context, _ time.Time) error {
	var template, project, instance struct{ ID string }
	if err := f.send(ctx, "flow", owner, "POST", "/v1/templates", map[string]any{"name": "Shop work", "description": "From idea to live"}, &template); err != nil {
		return err
	}
	steps := []any{
		map[string]any{"id": "stp_shop_todo", "key": "todo", "name": "To do", "type": "task", "position": 0},
		map[string]any{"id": "stp_shop_doing", "key": "doing", "name": "In progress", "type": "task", "position": 1},
		map[string]any{"id": "stp_shop_approval", "key": "approval", "name": "Approval", "type": "gate", "position": 2,
			"approval": map[string]any{"mode": "any", "required_approvers": 1, "approver_role_id": "", "rejection_step_id": "stp_shop_doing"}},
		map[string]any{"id": "stp_shop_done", "key": "done", "name": "Done", "type": "task", "position": 3},
	}
	transitions := []any{
		map[string]any{"id": "trn_shop_start", "key": "start", "name": "Start", "from_step_id": "stp_shop_todo", "to_step_id": "stp_shop_doing"},
		map[string]any{"id": "trn_shop_ask", "key": "ask", "name": "Ask for approval", "from_step_id": "stp_shop_doing", "to_step_id": "stp_shop_approval"},
		map[string]any{"id": "trn_shop_approve", "key": "approve", "name": "Approve", "from_step_id": "stp_shop_approval", "to_step_id": "stp_shop_done"},
	}
	if err := f.send(ctx, "flow", owner, "PATCH", "/v1/templates/"+template.ID, map[string]any{"steps": steps, "transitions": transitions}, nil); err != nil {
		return err
	}
	if err := f.send(ctx, "flow", owner, "POST", "/v1/projects", map[string]any{"name": "Spring launch", "key": "spring-launch",
		"description": "The new product page and the spring catalog", "template_id": template.ID, "channel_name": "website", "channel_already_exists": true}, &project); err != nil {
		return err
	}
	var all []struct {
		ID        string
		ProjectID string `json:"project_id"`
	}
	if err := f.send(ctx, "flow", owner, "GET", "/v1/instances", nil, &all); err != nil {
		return err
	}
	for _, i := range all {
		if i.ProjectID == project.ID {
			instance.ID = i.ID
		}
	}
	if instance.ID == "" {
		if err := f.send(ctx, "flow", owner, "POST", "/v1/instances", map[string]any{"template_id": template.ID, "project_id": project.ID, "team_id": f.team,
			"name": "Website and catalog", "key": "website"}, &instance); err != nil {
			return err
		}
	}
	for _, i := range board {
		var made struct{ ID string }
		if err := f.send(ctx, "flow", owner, "POST", "/v1/instances/"+instance.ID+"/items",
			map[string]any{"title": i.title, "description": i.description, "priority": i.priority, "assigned_agent_id": i.assignee.username, "tags": i.tags}, &made); err != nil {
			return err
		}
		at := "/v1/items/" + made.ID
		for n, t := range []string{"trn_shop_start", "trn_shop_ask"} {
			if n < i.steps {
				if err := f.send(ctx, "flow", owner, "POST", at+"/transition", map[string]any{"transition_id": t}, nil); err != nil {
					return err
				}
			}
		}
		for _, c := range i.comments {
			if err := f.send(ctx, "flow", c.from, "POST", at+"/comments", map[string]any{"body": c.body}, nil); err != nil {
				return err
			}
		}
		if i.steps == 3 {
			if err := f.send(ctx, "flow", owner, "POST", at+"/approve", map[string]any{"comment": "Looks good."}, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

func (f *fort) seedTeam(ctx context.Context, _ time.Time) error {
	var team struct{ ID string }
	if err := f.send(ctx, "hive", owner, "POST", "/v1/teams", map[string]any{"name": "Shop", "slug": "shop", "display_name": "Shop"}, &team); err != nil {
		return err
	}
	f.team = team.ID
	if err := f.send(ctx, "hive", owner, "POST", "/v1/projects", map[string]any{"name": "website", "team_id": team.ID}, nil); err != nil {
		return err
	}
	for _, p := range people {
		if p.kind != "agent" {
			continue
		}
		if err := f.send(ctx, "hive", owner, "POST", "/v1/agents",
			map[string]any{"id": p.username, "name": p.username, "team_id": team.ID, "project": "website"}, nil); err != nil {
			return err
		}
	}
	return nil
}

func (f *fort) seedUsage(ctx context.Context, now time.Time) error {
	return f.send(ctx, "supply-depot", owner, "POST", "/v1/ingest", usage(now), nil)
}

// send asks a service as p and reads the JSON answer into out, unless that is nil.
func (f *fort) send(ctx context.Context, name string, p person, method, path string, body, out any) error {
	var b []byte
	if body != nil {
		var err error
		if b, err = json.Marshal(body); err != nil {
			return err
		}
	}
	return f.sendRaw(ctx, name, p, method, path, "application/json", b, out)
}

func (f *fort) upload(ctx context.Context, p person, channel, name string, b []byte, out any) error {
	path := "/api/v1/channels/" + channel + "/attachments?filename=" + url.QueryEscape(name)
	return f.sendRaw(ctx, "sharkfin", p, "POST", path, "application/zip", b, out)
}

func (f *fort) sendRaw(ctx context.Context, name string, p person, method, path, kind string, body []byte, out any) error {
	i := slices.IndexFunc(services, func(s service) bool { return s.name == name })
	req, err := http.NewRequestWithContext(ctx, method, f.direct(services[i].offset)+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+f.idp.token(p, ""))
	req.Header.Set("Content-Type", kind)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		return fmt.Errorf("%s: %s %s as %s: %s: %s", name, method, path, p.username, strconv.Itoa(resp.StatusCode), strings.TrimSpace(string(b)))
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(b, out)
}
