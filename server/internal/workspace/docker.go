package workspace

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"ochi/server/internal/agent"
	"ochi/server/internal/filelimits"
)

//go:embed tools.json
var intrinsicTools []byte

type Config struct {
	Socket         string
	Image          string
	Network        string
	ComputeNetwork string
}

type Docker struct {
	config      Config
	engine      *http.Client
	bridge      *http.Client
	mu          sync.Mutex
	urls        map[string]string
	gates       map[string]*workspaceGate
	active      map[string]int
	lastUse     map[string]time.Time
	catalogMu   sync.Mutex
	discoveries map[string]*runCatalog
	tokenMu     sync.RWMutex
	tokens      map[string]string
}

// The server uses Docker only for workspace lifecycle. Workspace tools never
// receive the Docker socket or access the host desktop.
func NewDocker(config Config) *Docker {
	if config.Socket == "" {
		config.Socket = "/var/run/docker.sock"
	}
	if config.Image == "" {
		config.Image = "ochi-workspace:local"
	}
	if config.Network == "" {
		config.Network = "ochi"
	}
	if config.ComputeNetwork == "" {
		config.ComputeNetwork = "ochi-compute"
	}
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", config.Socket)
	}}
	bridgeTransport := http.DefaultTransport.(*http.Transport).Clone()
	bridgeTransport.ResponseHeaderTimeout = 30 * time.Second
	return &Docker{
		config: config,
		engine: &http.Client{Transport: transport, Timeout: 30 * time.Second},
		bridge: &http.Client{Transport: bridgeTransport, Timeout: 11 * time.Minute},
		urls:   make(map[string]string),
	}
}

func userContainer(userID string) string {
	hash := sha256.Sum256([]byte(userID))
	return "ochi-workspace-" + hex.EncodeToString(hash[:8])
}

func (d *Docker) ensure(ctx context.Context, userID string) (string, error) {
	unlock, err := d.lockWorkspace(ctx, workspaceKey(ctx, userID))
	if err != nil {
		return "", err
	}
	defer unlock()
	return d.ensureLocked(ctx, userID)
}

func (d *Docker) ensureWorkspaceLocked(ctx context.Context, userID string) (string, error) {
	if address := d.address(userID); address != "" {
		if err := d.healthy(ctx, address); err == nil {
			return address, nil
		} else if errors.Is(err, ErrContractMismatch) {
			return "", err
		}
		d.rememberAddress(userID, "")
	}
	name := userContainer(userID)
	var inspect struct {
		Config struct {
			Env []string `json:"Env"`
		} `json:"Config"`
		State struct {
			Running bool `json:"Running"`
		} `json:"State"`
	}
	status, err := d.request(ctx, http.MethodGet, "/containers/"+name+"/json", nil, &inspect)
	if err != nil && status != http.StatusNotFound {
		return "", err
	}
	if status == http.StatusNotFound {
		control := userID == "__admin__"
		env := []string{"EXTENSIONS_ROOT=/opt/extensions", "OCHI_MAX_FILE_BYTES=" + strconv.FormatInt(filelimits.MaxFileBytes(), 10)}
		mounts := []map[string]any{
			{"Type": "volume", "Source": name + "-data", "Target": "/data"},
			{"Type": "volume", "Source": "ochi-plugin-assets", "Target": "/opt/extensions", "ReadOnly": !control},
		}
		token, err := newBridgeToken()
		if err != nil {
			return "", err
		}
		env = append(env, "OCHI_BRIDGE_TOKEN="+token)
		if control {
			env = append(env, "OCHI_CONTROL_ONLY=1")
			mounts = append(mounts, map[string]any{"Type": "volume", "Source": "ochi-plugin-control", "Target": "/var/lib/ochi-control"})
		}
		labels := map[string]string{"app": "ochi", "workspace": name}
		if strings.HasPrefix(userID, "bot:") {
			labels["scope"], labels["computer"] = "bot", userID
		}
		container := map[string]any{
			"Image":  d.config.Image,
			"Labels": labels,
			"Env":    env,
			"HostConfig": map[string]any{
				"NetworkMode": d.config.Network,
				"ShmSize":     512 * 1024 * 1024,
				"Mounts":      mounts,
			},
		}
		if control {
			container["User"] = "root"
		}
		if _, err := d.request(ctx, http.MethodPost, "/containers/create?name="+name, container, nil); err != nil {
			return "", fmt.Errorf("create workspace: %w", err)
		}
		inspect.State.Running = false
		inspect.Config.Env = env
	}
	if err := d.rememberBridgeToken(userID, inspect.Config.Env); err != nil {
		return "", err
	}
	if !inspect.State.Running {
		if _, err := d.request(ctx, http.MethodPost, "/containers/"+name+"/start", nil, nil); err != nil {
			return "", fmt.Errorf("start workspace: %w", err)
		}
	}
	address := "http://" + name + ":8080"
	readyCtx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	ticker := time.NewTicker(300 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := d.healthy(readyCtx, address); err == nil {
			d.rememberAddress(userID, address)
			return address, nil
		} else if errors.Is(err, ErrContractMismatch) {
			return "", err
		}
		select {
		case <-readyCtx.Done():
			return "", errors.New("workspace bridge did not become ready; check workspace container logs")
		case <-ticker.C:
		}
	}
}

func (d *Docker) request(ctx context.Context, method, path string, body any, out any) (int, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://docker/v1.44"+path, reader)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := d.engine.Do(req)
	if err != nil {
		return 0, fmt.Errorf("Docker Engine: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		data, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return resp.StatusCode, fmt.Errorf("Docker HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	if out != nil {
		return resp.StatusCode, json.NewDecoder(resp.Body).Decode(out)
	}
	_, err = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode, err
}

func (d *Docker) healthy(ctx context.Context, address string) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, address+"/health", nil)
	resp, err := d.bridge.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("workspace health HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	if err != nil {
		return err
	}
	mode := "workspace"
	if strings.Contains(address, userContainer("__admin__")) {
		mode = "control"
	} else if strings.Contains(address, "ochi-compute-") {
		mode = "compute"
	}
	return CheckBridgeContract(data, mode)
}

func (d *Docker) DispatchAware() bool { return true }

func (d *Docker) Definitions(ctx context.Context, userID string) ([]agent.ToolDefinition, error) {
	// Describing tools must not provision a computer for an ordinary question.
	// A running admin bridge exposes the shared extensions; intrinsic tools are
	// available immediately even when no workspace has ever been started.
	definitions, err := decodeDefinitions(intrinsicTools, true)
	if err != nil {
		return nil, err
	}
	if scope, ok := agent.ScopeFromContext(ctx); ok {
		if scope.ComputeOnly {
			return computeDefinitions(definitions), nil
		}
		if scope.Bot {
			definitions = botDefinitions(definitions)
		}
	}
	return append(definitions, d.extensionDefinitions(ctx, userID)...), nil
}

// Bridge is bounded private control I/O; raw files use BridgeStream.
func (d *Docker) Bridge(ctx context.Context, userID, method, path string, data []byte) (int, http.Header, []byte, error) {
	if strings.HasPrefix(path, "/file?") {
		return 0, nil, nil, errors.New("workspace files require streaming I/O")
	}
	status, header, response, err := d.bridgeRequest(ctx, userID, method, path, bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return status, header, nil, err
	}
	defer response.Close()
	body, err := io.ReadAll(io.LimitReader(response, filelimits.BridgeResponseBytes+1))
	if err == nil && int64(len(body)) > filelimits.BridgeResponseBytes {
		err = errors.New("workspace response is too large")
	}
	return status, header, body, err
}

// BridgeStream keeps the workspace borrowed until the response body closes.
func (d *Docker) BridgeStream(ctx context.Context, userID, method, path string, body io.Reader, size int64) (int, http.Header, io.ReadCloser, error) {
	if !strings.HasPrefix(path, "/file?") {
		return 0, nil, nil, errors.New("streaming I/O is restricted to workspace files")
	}
	if size < 0 || size > filelimits.MaxFileBytes() {
		return 0, nil, nil, errors.New("workspace file exceeds the configured transfer limit")
	}
	status, header, response, err := d.bridgeRequest(ctx, userID, method, path, body, size)
	if err != nil {
		return status, header, nil, err
	}
	if status < 400 && method == http.MethodGet {
		if length, parseErr := strconv.ParseInt(header.Get("Content-Length"), 10, 64); parseErr == nil && length > filelimits.MaxFileBytes() {
			response.Close()
			return status, header, nil, errors.New("workspace file exceeds the configured transfer limit")
		}
	}
	return status, header, response, nil
}

type borrowedBody struct {
	io.ReadCloser
	release func()
	once    sync.Once
}

func (b *borrowedBody) Close() error {
	err := b.ReadCloser.Close()
	b.once.Do(b.release)
	return err
}

func (d *Docker) bridgeRequest(ctx context.Context, userID, method, path string, body io.Reader, size int64) (int, http.Header, io.ReadCloser, error) {
	address, release, err := d.borrow(ctx, userID)
	if err != nil {
		return 0, nil, nil, agent.MarkToolNotExecuted(err)
	}
	req, err := http.NewRequestWithContext(ctx, method, address+path, body)
	if err != nil {
		release()
		return 0, nil, nil, agent.MarkToolNotExecuted(err)
	}
	req.ContentLength = size
	req.Header.Set("Content-Type", "application/octet-stream")
	setScopeHeaders(req, ctx)
	d.setBridgeAuth(req, userID)
	if strings.HasPrefix(path, "/extensions/") {
		req.Header.Set("Content-Type", "application/json")
	}
	client := d.bridge
	if strings.HasPrefix(path, "/file?") {
		// File duration follows the caller's cancellation, not the small control
		// request deadline. Response headers still have a transport timeout.
		streamClient := *d.bridge
		streamClient.Timeout = 0
		client = &streamClient
	}
	resp, err := client.Do(req)
	if err != nil {
		release()
		return 0, nil, nil, err
	}
	return resp.StatusCode, resp.Header.Clone(), &borrowedBody{ReadCloser: resp.Body, release: release}, nil
}

type State struct {
	Kind              string `json:"kind"`
	UserID            string `json:"user_id"`
	Container         string `json:"container"`
	State             string `json:"state"`
	Running           bool   `json:"running"`
	Image             string `json:"image"`
	ImageID           string `json:"image_id,omitempty"`
	ConfiguredImage   string `json:"configured_image"`
	ConfiguredImageID string `json:"configured_image_id,omitempty"`
	// Unknown when the configured image has not been pulled or cannot be inspected.
	UpdateAvailable *bool `json:"update_available"`
}

func (d *Docker) Inspect(ctx context.Context, userID string) (State, error) {
	state := State{UserID: userID, Container: userContainer(userID), State: "not_created", Image: d.config.Image, ConfiguredImage: d.config.Image}
	state.Kind = "workspace"
	if userID == "__admin__" {
		state.Kind = "control"
	}
	var inspect struct {
		Image  string                 `json:"Image"`
		Config struct{ Image string } `json:"Config"`
		State  struct {
			Running bool
			Status  string
		} `json:"State"`
	}
	status, err := d.request(ctx, http.MethodGet, "/containers/"+state.Container+"/json", nil, &inspect)
	if status == http.StatusNotFound {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	state.State, state.Running, state.Image = inspect.State.Status, inspect.State.Running, inspect.Config.Image
	state.ImageID = inspect.Image
	state.ConfiguredImageID, _ = d.configuredImageID(ctx)
	if state.ImageID != "" && state.ConfiguredImageID != "" {
		available := state.ImageID != state.ConfiguredImageID
		state.UpdateAvailable = &available
	}
	return state, nil
}

func (d *Docker) configuredImageID(ctx context.Context) (string, error) {
	var image struct{ ID string }
	_, err := d.request(ctx, http.MethodGet, "/images/"+url.PathEscape(d.config.Image)+"/json", nil, &image)
	return image.ID, err
}

func (d *Docker) Manage(ctx context.Context, userID, action string) (State, error) {
	unlock, err := d.lockWorkspace(ctx, userID)
	if err != nil {
		return State{}, err
	}
	defer unlock()
	name := userContainer(userID)
	switch action {
	case "start":
		if _, err := d.ensureWorkspaceLocked(ctx, userID); err != nil {
			return State{}, err
		}
	case "stop", "rebuild":
		d.mu.Lock()
		busy := d.active[userID] > 0
		d.mu.Unlock()
		if busy {
			return State{}, errors.New("workspace has an active request")
		}
		if action == "rebuild" {
			imageID, err := d.configuredImageID(ctx)
			if err != nil {
				return State{}, fmt.Errorf("configured workspace image is unavailable: %w", err)
			}
			if imageID == "" {
				return State{}, errors.New("configured workspace image has no image ID")
			}
		}
		d.rememberAddress(userID, "")
		state, err := d.Inspect(ctx, userID)
		if err != nil {
			return state, err
		}
		if state.Running {
			if _, err := d.request(ctx, http.MethodPost, "/containers/"+name+"/stop?t=15", nil, nil); err != nil {
				return state, err
			}
		}
		if action == "rebuild" {
			if state.State != "not_created" {
				// The container is replaced, never its named data/extension volumes.
				if _, err := d.request(ctx, http.MethodDelete, "/containers/"+name, nil, nil); err != nil {
					return state, err
				}
			}
			if _, err := d.ensureWorkspaceLocked(ctx, userID); err != nil {
				return state, err
			}
		}
	default:
		return State{}, errors.New("unknown workspace action")
	}
	return d.Inspect(ctx, userID)
}

func (d *Docker) Call(ctx context.Context, userID, name string, args json.RawMessage) (agent.ToolResult, error) {
	extensionCall := name == "skills_list" || name == "skills_read" || name == "tool_search" || strings.HasPrefix(name, "mcp_")
	if extensionCall {
		access, ok := agent.ExtensionAccessFromContext(ctx)
		if scope, scoped := agent.ScopeFromContext(ctx); scoped && scope.RunID != "" && !ok {
			return agent.ToolResult{}, agent.MarkToolNotExecuted(errors.New("extension access has not been resolved for this user"))
		}
		if ok && name == "skills_read" {
			var input struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(args, &input) == nil {
				allowed := false
				for _, id := range access.Skills {
					allowed = allowed || id == input.ID
				}
				if !allowed {
					return agent.ToolResult{}, agent.MarkToolNotExecuted(errors.New("skill is unavailable or disabled for this user"))
				}
			}
		}
	}
	definitions, err := d.Definitions(ctx, userID)
	if err != nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
	}
	var definition *agent.ToolDefinition
	for i := range definitions {
		if definitions[i].Name == name {
			definition = &definitions[i]
			break
		}
	}
	if definition == nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(errors.New("tool is unavailable or has not been discovered"))
	}
	if err := agent.ValidateToolArguments(*definition, args); err != nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
	}
	ctx, err = executionContext(ctx, name, args)
	if err != nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
	}
	targetID := userID
	if name == "tool_search" || strings.HasPrefix(name, "mcp_") {
		targetID = "__admin__"
	}
	address, release, err := d.borrow(ctx, targetID)
	if err != nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
	}
	defer release()
	if err := ctx.Err(); err != nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
	}
	// The bridge cannot abort a dispatched operation when its HTTP client goes
	// away. Drain that operation before releasing the user's shared desktop.
	callCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), d.bridge.Timeout)
	defer cancel()
	if name == "exec" || strings.HasPrefix(name, "browser_") || strings.HasPrefix(name, "computer_") {
		if scope, ok := agent.ScopeFromContext(ctx); ok && scope.RunID != "" {
			var id [16]byte
			if _, err := rand.Read(id[:]); err != nil {
				return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
			}
			scope.OperationID = hex.EncodeToString(id[:])
			ctx = agent.WithRunScope(ctx, scope)
			callCtx = agent.WithRunScope(callCtx, scope)
			stop := context.AfterFunc(ctx, func() {
				terminate, done := context.WithTimeout(context.Background(), 5*time.Second)
				defer done()
				// Cancel only this operation. Revoking computer access must leave the
				// run able to continue in scratch, and a later grant usable again.
				request, err := http.NewRequestWithContext(agent.WithRunScope(terminate, scope), http.MethodPost, address+"/runs/interrupt", strings.NewReader(`{}`))
				if err != nil {
					return
				}
				request.Header.Set("Content-Type", "application/json")
				setScopeHeaders(request, agent.WithRunScope(terminate, scope))
				d.setBridgeAuth(request, userID)
				if response, err := d.bridge.Do(request); err == nil {
					response.Body.Close()
				}
			})
			defer stop()
		}
	}
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, address+"/tools/"+url.PathEscape(name), bytes.NewReader(args))
	if err != nil {
		return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
	}
	req.Header.Set("Content-Type", "application/json")
	setScopeHeaders(req, ctx)
	d.setBridgeAuth(req, targetID)
	if err := agent.MarkToolDispatched(ctx); err != nil {
		return agent.ToolResult{}, err
	}
	resp, err := d.bridge.Do(req)
	if err != nil {
		return agent.ToolResult{}, err
	}
	defer resp.Body.Close()
	var envelope struct {
		OK          bool                     `json:"ok"`
		Result      json.RawMessage          `json:"result"`
		Error       string                   `json:"error"`
		ErrorDetail *agent.ToolArgumentError `json:"error_detail"`
		NotExecuted bool                     `json:"not_executed"`
		Terminal    bool                     `json:"terminal"`
		Uncertain   bool                     `json:"uncertain"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8*1024*1024)).Decode(&envelope); err != nil {
		return agent.ToolResult{}, err
	}
	if !envelope.OK {
		if envelope.ErrorDetail != nil {
			return agent.ToolResult{}, agent.MarkToolNotExecuted(envelope.ErrorDetail)
		}
		message := envelope.Error
		if message == "" {
			message = fmt.Sprintf("workspace returned HTTP %d", resp.StatusCode)
		}
		err := errors.New(message)
		if envelope.NotExecuted || resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusNotFound {
			return agent.ToolResult{}, agent.MarkToolNotExecuted(err)
		}
		if envelope.Terminal && !envelope.Uncertain {
			return agent.ToolResult{}, agent.MarkToolFailed(err)
		}
		return agent.ToolResult{}, err
	}
	if resp.StatusCode != http.StatusOK || len(envelope.Result) == 0 || bytes.Equal(envelope.Result, []byte("null")) {
		return agent.ToolResult{}, errors.New("workspace returned an invalid tool result")
	}
	if name == "tool_search" {
		envelope.Result, err = d.recordDiscovery(ctx, userID, envelope.Result)
		if err != nil {
			return agent.ToolResult{}, err
		}
	}
	var image struct {
		MIME string `json:"mime_type"`
		Data string `json:"data"`
	}
	var result map[string]json.RawMessage
	if json.Unmarshal(envelope.Result, &result) == nil {
		if nested := result["image"]; len(nested) > 0 {
			_ = json.Unmarshal(nested, &image)
			if image.Data != "" {
				// Keep dimensions and coordinate space beside the separate image.
				var metadata map[string]json.RawMessage
				if json.Unmarshal(nested, &metadata) == nil {
					delete(metadata, "data")
					result["image"], _ = json.Marshal(metadata)
				}
			}
		} else if len(result["data"]) > 0 {
			_ = json.Unmarshal(envelope.Result, &image)
			delete(result, "data")
		}
		if image.Data != "" {
			output, _ := json.Marshal(result)
			return agent.ToolResult{Output: string(output), Screenshot: "data:" + image.MIME + ";base64," + image.Data}, nil
		}
	}
	return agent.ToolResult{Output: string(envelope.Result)}, nil
}

func newBridgeToken() (string, error) {
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(token[:]), nil
}

func (d *Docker) rememberBridgeToken(key string, env []string) error {
	for _, value := range env {
		if token, ok := strings.CutPrefix(value, "OCHI_BRIDGE_TOKEN="); ok && len(token) == 64 {
			d.tokenMu.Lock()
			defer d.tokenMu.Unlock()
			if d.tokens == nil {
				d.tokens = make(map[string]string)
			}
			d.tokens[key] = token
			return nil
		}
	}
	return fmt.Errorf("%w: rebuild workspace to provision private bridge authentication", ErrContractMismatch)
}

func (d *Docker) setBridgeAuth(req *http.Request, userID string) {
	key := workspaceKey(req.Context(), userID)
	d.tokenMu.RLock()
	req.Header.Set("Authorization", "Bearer "+d.tokens[key])
	d.tokenMu.RUnlock()
}

func setScopeHeaders(req *http.Request, ctx context.Context) {
	if scope, ok := agent.ScopeFromContext(ctx); ok {
		data, _ := json.Marshal(scope)
		req.Header.Set("X-Run-Scope", string(data))
	}
	if access, ok := agent.ExtensionAccessFromContext(ctx); ok {
		data, _ := json.Marshal(access)
		req.Header.Set("X-Ochi-Extensions", string(data))
	}
}

func (d *Docker) DesktopURL(ctx context.Context, userID string) (string, error) {
	if _, err := d.ensure(ctx, userID); err != nil {
		return "", err
	}
	return "ws://" + userContainer(workspaceKey(ctx, userID)) + ":6080/websockify", nil
}
func (d *Docker) DesktopViewURL(ctx context.Context, userID string) (string, error) {
	if _, err := d.ensure(ctx, userID); err != nil {
		return "", err
	}
	return "ws://" + userContainer(workspaceKey(ctx, userID)) + ":6081/websockify", nil
}

func (d *Docker) BorrowDesktop(ctx context.Context, userID string) (func(), error) {
	_, release, err := d.borrow(ctx, userID)
	return release, err
}
