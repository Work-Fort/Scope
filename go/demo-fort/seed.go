// SPDX-License-Identifier: Apache-2.0

package main

import (
	"archive/zip"
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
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

// Everything here is made up. Larkspur Lamps doesn't exist, and nothing
// comes from a real fort. Keep it so: these texts go on Google Play.
const fortName = "Larkspur Lamps"

// person is someone in the fort. kind is "user" or "agent".
type person struct{ username, name, kind string }

func (p person) sub() string { return "demo-" + p.username }

var (
	owner  = person{"maya", "Maya Chen", "user"}
	sam    = person{"sam", "Sam Ortiz", "user"}
	priya  = person{"priya", "Priya Nair", "user"}
	design = person{"design-agent", "Design Agent", "agent"} // also asks Flow's questions in chat
	web    = person{"web-agent", "Web Agent", "agent"}
	docs   = person{"docs-agent", "Docs Agent", "agent"}
	qa     = person{"qa-agent", "QA Agent", "agent"}

	people = []person{owner, sam, priya, design, web, docs, qa}
)

// A message's time is one of the morning on which the data is made, such as "9:12".
type message struct {
	at        string
	from      person
	body      string
	reactions map[string][]person
}

type channel struct {
	name     string
	messages []message
}

// The decision goes to #website after its message, so a phone shows both.
var channels = []channel{
	{"general", []message{
		{"8:31", sam, "Morning all! The photos of the Dome lamp are in the shared folder.", map[string][]person{"🎉": {owner, priya}}},
		{"8:36", priya, "They look great. The one by the window is my favorite.", nil},
		{"8:52", docs, "I drafted captions for all 24 photos. They're ready for a read-through.", map[string][]person{"👍": {sam}}},
		{"9:04", owner, "Thanks, everyone. The Dome goes on sale on Thursday.", map[string][]person{"🚀": {sam, priya}}},
	}},
	{"support", []message{
		{"8:44", priya, "Two customers asked which bulb fits the Dome lamp.", nil},
		{"8:47", docs, "Any E27 bulb up to 40 watts. I added that to the lamp's guide.", map[string][]person{"🙏": {priya}}},
		{"8:58", priya, "Perfect, I'll send them the link.", nil},
	}},
	{"warehouse", []message{
		{"8:20", sam, "The first delivery is here: 140 lamps, nothing broken.", map[string][]person{"👏": {owner}}},
		{"8:55", qa, "I checked the delivery against the order. Everything is there.", nil},
	}},
	{"website", []message{
		{"9:12", owner, "Show me four different designs for the lamp page.", nil},
	}},
}

// live are messages that arrive while the fort runs, one for each Enter, to show
// a notification. They mention the owner, so they always notify.
var live = []message{
	{"", web, "@maya the lamp page is live. The first orders are coming in!", nil},
	{"", qa, "@maya I checked the live page on five phones. Everything works.", nil},
	{"", docs, "@maya the bulb guide is updated. Could you take a look?", nil},
}

const (
	question   = "Which design for the lamp page?"
	questionAt = "9:20"
	answer     = "C" // of designs, with -answered
	answerAt   = "9:41"
	fileAt     = "9:08" // of the file in #general
)

// designs are the answers to question. Each has a picture, and overview has all of them in one.
var designs = []struct{ id, label, picture string }{
	{"A", "Magazine", "lamp-a.jpg"}, {"B", "Dark", "lamp-b.jpg"}, {"C", "Poster", "lamp-c.jpg"}, {"D", "Living room", "lamp-d.jpg"},
}

const overview = "lamp-all.jpg"

//go:embed pictures
var pictures embed.FS

type item struct {
	title, description, priority string
	assignee                     person
	tags                         []string
	steps                        int // how far it has moved on the board
	due                          int // days from today, or noDate
	comments                     []message
	decision                     bool // the owner picks one of designs
}

const noDate = -1

// project is a project with one board. Its channel is one of channels.
type project struct {
	name, key, description, channel, board string
	items                                  []item
}

// What waits for an approval is in the owner's Action Queue: seven items of three projects.
var projects = []project{
	{"Dome lamp", "dome-lamp", "The new lamp, its page and its photos", "website", "Lamp page and photos", []item{
		{title: "Choose the design of the lamp page", description: "Pick the one that goes live.", priority: "high",
			assignee: owner, tags: []string{"website"}, steps: 2, due: 0, decision: true},
		{title: "Write captions for the lamp photos", description: "One or two sentences for each of the 24 photos.", priority: "normal",
			assignee: owner, tags: []string{"photos"}, steps: 2, due: 1, comments: []message{{"8:53", docs, "All 24 captions are drafted.", nil}}},
		{title: "Choose the name of the blue lamp", description: "Three names are left: Harbor, Midnight and Ink.", priority: "normal",
			assignee: owner, tags: []string{"photos"}, steps: 2, due: 3},
		{title: "Keep the cart after signing in", description: "Lamps put in the cart before signing in must still be there afterwards.", priority: "high",
			assignee: web, tags: []string{"website"}, steps: 1, due: 2, comments: []message{{"9:15", web, "The cart now moves to the account at sign-in. Writing tests next.", nil}}},
		{title: "Test checkout with a screen reader", description: "Go through checkout on Android with TalkBack and note what isn't read out.", priority: "normal",
			assignee: qa, tags: []string{"accessibility"}, steps: 1, due: 4},
		{title: "Add a gift card option", description: "Let customers buy a gift card and send it by email.", priority: "normal", assignee: web, tags: []string{"website"}, due: noDate},
		{title: "Plan the autumn photo shoot", description: "Pick a date, a room, and the ten lamps to show.", priority: "low", assignee: sam, tags: []string{"photos"}, due: noDate},
		{title: "Translate the bulb guide to Spanish", description: "Two pages. Keep the measurements in centimeters.", priority: "normal", assignee: docs, tags: []string{"docs"}, due: 6},
		{title: "Speed up lamp photos on phones", description: "Serve a smaller photo to small screens.", priority: "high", assignee: web, tags: []string{"website"}, steps: 3, due: noDate},
		{title: "Update the returns page", description: "Say that returns are free for 60 days.", priority: "normal", assignee: docs, tags: []string{"docs"}, steps: 3, due: noDate},
	}},
	{"Customer support", "customer-support", "Answers, guides and returns", "support", "Support", []item{
		{title: "Refund a broken lamp", description: "The customer sent photos. The shade broke on the way.", priority: "high", assignee: owner, tags: []string{"returns"}, steps: 2, due: 0,
			comments: []message{{"8:49", priya, "The photos are clear. I'd refund it in full.", nil}}},
		{title: "Send the answer about bulbs", description: "Two customers asked which bulb fits the Dome lamp.", priority: "normal", assignee: owner, tags: []string{"answers"}, steps: 2, due: 1},
	}},
	{"Warehouse", "warehouse", "Stock and deliveries", "warehouse", "Warehouse", []item{
		{title: "Order 60 more Dome lamps", description: "At this pace the lamps run out in three weeks.", priority: "normal", assignee: owner, tags: []string{"stock"}, steps: 2, due: 3},
		{title: "Try a new packing tape", description: "It's made of paper and costs the same.", priority: "low", assignee: owner, tags: []string{"packing"}, steps: 2, due: noDate},
	}},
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

// Supply Depot tags the account with the most left as recommended. That is the second one,
// so the pictures show the first without the tag.
var accounts = []account{
	{"claude", "Team plan", []model{{"claude-opus-5-6", "opus"}, {"claude-sonnet-5-6", "sonnet"}},
		[]window{{"weekly", 61, 76 * time.Hour}, {"session", 38, 3 * time.Hour}}},
	{"claude", "Support plan", []model{{"claude-haiku-5-5", "haiku"}, {"claude-sonnet-5-6", "sonnet"}},
		[]window{{"weekly", 30, 31 * time.Hour}, {"session", 22, 2 * time.Hour}}},
}

// shares are the projects that use the accounts, and how much of every hour's use is each one's.
var shares = []struct {
	project string
	parts   int64
}{{"website", 8}, {"photos", 5}, {"support", 4}, {"warehouse", 3}, {"newsletter", 2}}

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
			for j, s := range shares {
				part := busy * s.parts
				messages = append(messages, map[string]any{
					"provider": a.provider, "account": a.name, "id": fmt.Sprintf("demo-%d-%s-%d", i, s.project, hour), "ts": at.UnixMilli(),
					"project": s.project, "session": fmt.Sprintf("demo-%d-%d-%d", i, j, hour/6), "model": m.name, "family": m.family,
					"input": 600 * part, "output": 420 * part, "cr": 9_600 * part, "cw5m": 1_040 * part, "cw1h": 0,
					"attribution": map[string]any{"agent_id": agents[(hour+i+j)%len(agents)].username, "runtime": "adjutant-acp", "flow_team_id": teams[(hour+i+j)%len(teams)]},
				})
			}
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
	if err := checkTime(now); err != nil {
		return err
	}
	for _, step := range []func(context.Context, time.Time) error{f.seedPylon, f.seedChat, f.seedTeam, f.seedBoards, f.seedUsage, f.setTimes} {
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
			f.chatTimes = append(f.chatTimes, chatTime{c.name, sent.Seq.String(), m.at})
			for emoji, from := range m.reactions {
				for _, p := range from {
					if err := f.send(ctx, "sharkfin", p, "PUT", at+"/messages/"+sent.Seq.String()+"/reactions/"+url.PathEscape(emoji), nil, nil); err != nil {
						return err
					}
				}
			}
		}
	}
	return f.seedFile(ctx)
}

// seedFile posts a file that is large enough to see its download run.
func (f *fort) seedFile(ctx context.Context) error {
	b, err := photos(8)
	if err != nil {
		return err
	}
	var file struct{ Attachment struct{ ID string } }
	if err := f.upload(ctx, sam, "general", "dome-lamp-photos.zip", b, &file); err != nil {
		return err
	}
	var sent struct{ Seq json.Number }
	if err := f.send(ctx, "sharkfin", sam, "POST", "/api/v1/channels/general/messages",
		map[string]any{"body": "Here are the full-size photos for print.", "attachment_ids": []string{file.Attachment.ID}}, &sent); err != nil {
		return err
	}
	f.chatTimes = append(f.chatTimes, chatTime{"general", sent.Seq.String(), fileAt})
	return nil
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

func (f *fort) seedBoards(ctx context.Context, now time.Time) error {
	var template struct{ ID string }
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
	for _, p := range projects {
		if err := f.seedProject(ctx, now, template.ID, p); err != nil {
			return err
		}
	}
	return nil
}

func (f *fort) seedProject(ctx context.Context, now time.Time, template string, p project) error {
	var made, instance struct{ ID string }
	if err := f.send(ctx, "flow", owner, "POST", "/v1/projects", map[string]any{"name": p.name, "key": p.key,
		"description": p.description, "template_id": template, "channel_name": p.channel, "channel_already_exists": true}, &made); err != nil {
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
		if i.ProjectID == made.ID {
			instance.ID = i.ID
		}
	}
	if instance.ID == "" {
		if err := f.send(ctx, "flow", owner, "POST", "/v1/instances", map[string]any{"template_id": template, "project_id": made.ID, "team_id": f.team,
			"name": p.board, "key": p.channel}, &instance); err != nil {
			return err
		}
	}
	for _, i := range p.items {
		if err := f.seedItem(ctx, now, instance.ID, i); err != nil {
			return err
		}
	}
	return nil
}

func (f *fort) seedItem(ctx context.Context, now time.Time, instance string, i item) error {
	fields := map[string]any{}
	if i.due != noDate {
		due, err := clock(now.AddDate(0, 0, i.due), "17:00")
		if err != nil {
			return err
		}
		fields["due_at"] = due.Format(time.RFC3339)
	}
	var made struct{ ID string }
	if err := f.send(ctx, "flow", owner, "POST", "/v1/instances/"+instance+"/items", map[string]any{"title": i.title, "description": i.description,
		"priority": i.priority, "assigned_agent_id": i.assignee.username, "tags": i.tags, "fields": fields}, &made); err != nil {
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
		var comment struct{ ID string }
		if err := f.send(ctx, "flow", c.from, "POST", at+"/comments", map[string]any{"body": c.body}, &comment); err != nil {
			return err
		}
		f.commentTimes = append(f.commentTimes, commentTime{comment.ID, c.at})
	}
	if i.decision {
		return f.decide(ctx, made.ID)
	}
	if i.steps == 3 {
		return f.send(ctx, "flow", owner, "POST", at+"/approve", map[string]any{"comment": "Looks good."}, nil)
	}
	return nil
}

// decide asks the owner in chat which design to take, as a card whose answer approves the item.
func (f *fort) decide(ctx context.Context, item string) error {
	files := map[string]string{}
	attach := func(name string) error {
		b, err := pictures.ReadFile("pictures/" + name)
		if err != nil {
			return err
		}
		var file struct{ ID string }
		err = f.sendRaw(ctx, "flow", design, "POST", "/v1/items/"+item+"/attachments?filename="+url.QueryEscape(name), "image/jpeg", b, &file)
		files[name] = file.ID
		return err
	}
	if err := attach(overview); err != nil {
		return err
	}
	card := map[string]any{"channel": "website", "question": question, "for": []string{owner.username}, "allow_other": false}
	var options []any
	for _, d := range designs {
		option := map[string]any{"id": d.id, "label": d.label, "action": "approve"}
		if f.optionPictures {
			if err := attach(d.picture); err != nil {
				return err
			}
			option["attachment_id"] = files[d.picture]
		}
		options = append(options, option)
	}
	if !f.optionPictures {
		card["item_attachment_ids"] = []string{files[overview]}
	}
	card["options"] = options
	var posted struct {
		Seq int `json:"question_seq"`
	}
	if err := f.send(ctx, "flow", design, "POST", "/v1/items/"+item+"/gate-card", card, &posted); err != nil {
		return err
	}
	f.chatTimes = append(f.chatTimes, chatTime{"website", strconv.Itoa(posted.Seq), questionAt})
	if !f.answered {
		return nil
	}
	at := "/api/v1/channels/website/messages/" + strconv.Itoa(posted.Seq) + "/a2ui-respond"
	if err := f.send(ctx, "sharkfin", owner, "POST", at, map[string]any{"choices": []string{answer}}, nil); err != nil {
		return err
	}
	// The answer is the next message. Flow hears of it and approves the item.
	f.chatTimes = append(f.chatTimes, chatTime{"website", strconv.Itoa(posted.Seq + 1), answerAt})
	for range 50 {
		var now struct {
			Step string `json:"current_step_id"`
		}
		if err := f.send(ctx, "flow", owner, "GET", "/v1/items/"+item, nil, &now); err != nil {
			return err
		}
		if now.Step == "stp_shop_done" {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return errors.New("the answer in chat didn't approve the item")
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
