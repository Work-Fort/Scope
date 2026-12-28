// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

// probeTimeout is how long one model server may take to answer.
const probeTimeout = 1500 * time.Millisecond

// Kinds of model servers, as the page names them.
const (
	serverOllama   = "ollama"
	serverLlamaCpp = "llama_cpp"
	serverVllm     = "vllm"
)

// scanTarget is one well-known port to look at. Only the user's click on "Scan
// for local servers" probes these; nothing else in the app does.
type scanTarget struct {
	kind string
	port uint16
	path string
}

var defaultTargets = []scanTarget{
	{serverOllama, 11434, "/api/tags"},
	{serverLlamaCpp, 8080, "/v1/models"},
	{serverVllm, 8000, "/v1/models"},
}

// FoundServer is a model server that runs on this computer.
type FoundServer struct {
	Kind   string   `json:"kind"`
	Port   uint16   `json:"port"`
	Models []string `json:"models"`
	// BaseURL is how agent containers reach it.
	BaseURL string `json:"base_url"`
	// OpenAIBaseURL is the OpenAI-compatible base for providers.
	OpenAIBaseURL string `json:"openai_base_url"`
}

// parseModels reads the model names from an Ollama /api/tags or an OpenAI
// /v1/models answer. It reports false for anything else.
func parseModels(kind string, body []byte) ([]string, bool) {
	list, keys := "data", []string{"id"}
	if kind == serverOllama {
		list, keys = "models", []string{"name", "model"}
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(body, &top) != nil {
		return nil, false
	}
	var entries []json.RawMessage
	if json.Unmarshal(top[list], &entries) != nil || entries == nil {
		return nil, false
	}
	names := []string{}
	for _, raw := range entries {
		var entry map[string]any
		if json.Unmarshal(raw, &entry) != nil {
			continue
		}
		for _, k := range keys {
			v, ok := entry[k]
			if !ok {
				continue
			}
			if name, ok := v.(string); ok {
				names = append(names, name)
			}
			break
		}
	}
	return names, true
}

// scan probes each target on host at the same time and keeps their order.
func scan(ctx context.Context, client *http.Client, host string, targets []scanTarget, hostAlias string) []FoundServer {
	answers := make([]*FoundServer, len(targets))
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Go(func() { answers[i] = probeServer(ctx, client, host, t, hostAlias) })
	}
	wg.Wait()
	found := []FoundServer{}
	for _, a := range answers {
		if a != nil {
			found = append(found, *a)
		}
	}
	return found
}

func probeServer(ctx context.Context, client *http.Client, host string, t scanTarget, hostAlias string) *FoundServer {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://%s:%d%s", host, t.port, t.path), nil)
	if err != nil {
		return nil
	}
	res, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer))
	if err != nil {
		return nil
	}
	models, ok := parseModels(t.kind, body)
	if !ok {
		return nil
	}
	base := fmt.Sprintf("http://%s:%d", hostAlias, t.port)
	return &FoundServer{Kind: t.kind, Port: t.port, Models: models, BaseURL: base, OpenAIBaseURL: base + "/v1"}
}
