package agent

import (
	"context"
	"errors"
	"sync"
)

// SkillIndexSource lists metadata only. Callers capture it once at run start
// after permission checks; reading instruction bodies remains demand-driven.
type SkillIndexSource interface {
	SkillsIndex(context.Context, string) (string, error)
}

// ToolExecution describes scheduler safety, not model-facing instructions.
// Missing metadata is conservative: serial execution without automatic retries.
type ToolExecution struct {
	ReadOnly     bool     `json:"read_only"`
	ParallelSafe bool     `json:"parallel_safe"`
	RetrySafe    bool     `json:"retry_safe"`
	ExternalSend bool     `json:"external_send"`
	Irreversible bool     `json:"irreversible"`
	Resources    []string `json:"resources,omitempty"`
}

// ErrToolNotExecuted marks an error proven to have occurred before the tool's
// underlying effect could start (e.g. validation, permission, routing, lease,
// or bridge pre-execution refusal).
var ErrToolNotExecuted = errors.New("tool did not execute")

// ErrToolFailed marks an acknowledged terminal tool failure (distinct from a
// lost response or ambiguous mid-flight interruption after dispatch).
var ErrToolFailed = errors.New("tool failed")

type toolOutcomeError struct {
	kind error
	err  error
}

func (e *toolOutcomeError) Error() string { return e.err.Error() }
func (e *toolOutcomeError) Unwrap() error { return e.err }
func (e *toolOutcomeError) Is(target error) bool {
	return target == e.kind || errors.Is(e.err, target)
}

func MarkToolNotExecuted(err error) error {
	if err == nil || errors.Is(err, ErrDispatchFatal) || errors.Is(err, ErrRunParked) || errors.Is(err, ErrToolNotExecuted) {
		return err
	}
	return &toolOutcomeError{kind: ErrToolNotExecuted, err: err}
}

func MarkToolFailed(err error) error {
	if err == nil || errors.Is(err, ErrDispatchFatal) || errors.Is(err, ErrRunParked) || errors.Is(err, ErrToolFailed) || errors.Is(err, ErrToolNotExecuted) {
		return err
	}
	return &toolOutcomeError{kind: ErrToolFailed, err: err}
}

func MarkDispatchFatal(err error) error {
	if err == nil || errors.Is(err, ErrRunParked) || errors.Is(err, ErrDispatchFatal) {
		return err
	}
	return &toolOutcomeError{kind: ErrDispatchFatal, err: err}
}

// ToolDispatchAware is implemented by ToolSources (such as workspace.Docker)
// that call MarkToolDispatched right at their external transport boundary after
// completing local validation, routing, and container readiness checks.
type ToolDispatchAware interface {
	DispatchAware() bool
}

type dispatchGuardKey struct{}

type DispatchGuard struct {
	mu         sync.Mutex
	begin      func() error
	dispatched bool
	err        error
}

func WithDispatchGuard(ctx context.Context, begin func() error) (context.Context, *DispatchGuard) {
	guard := &DispatchGuard{begin: begin}
	return context.WithValue(ctx, dispatchGuardKey{}, guard), guard
}

func (g *DispatchGuard) Dispatched() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.dispatched
}

// MarkToolDispatched commits durable effect tracking right before a tool's
// side effect crosses its external or persistent mutation boundary.
func MarkToolDispatched(ctx context.Context) error {
	guard, ok := ctx.Value(dispatchGuardKey{}).(*DispatchGuard)
	if !ok || guard == nil {
		return nil
	}
	guard.mu.Lock()
	defer guard.mu.Unlock()
	if guard.dispatched {
		return nil
	}
	if guard.err != nil {
		return MarkDispatchFatal(guard.err)
	}
	if err := ctx.Err(); err != nil {
		return MarkToolNotExecuted(err)
	}
	if guard.begin != nil {
		if err := guard.begin(); err != nil {
			guard.err = err
			return MarkDispatchFatal(err)
		}
	}
	guard.dispatched = true
	return MarkToolNotExecuted(ctx.Err())
}
