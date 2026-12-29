package game

import (
	"log/slog"
	"time"

	"github.com/gwenaf/linos/internal/pack"
)

// scored is points kept hidden until the track ends, for a team or a solo player.
type scored struct {
	unit   any
	points int
}

// answer handles an answer typed or picked on a phone: by the buzz holder, or by everyone in simultaneous mode.
func (r *Room) answer(c *Client, m Message, at time.Time) {
	var d struct {
		Guess string `json:"guess"`
		Value string `json:"value"`
	}
	if !r.decode(c, m, &d) {
		return
	}
	p := c.player
	switch {
	case p.name == "":
		r.sendError(c, "not-identified", "identify first")
		return
	case r.trackState != trackLive:
		r.sendError(c, "wrong-state", "no track is being played")
		return
	case r.rules.via != "device":
		r.sendError(c, "oral-answers", "answers are given aloud for this track")
		return
	}
	if r.rules.mode == "simultaneous" {
		r.simultaneousAnswer(c, d.Guess, d.Value, at)
		return
	}

	if r.holder != p || r.holderAnswered {
		r.sendError(c, "not-your-turn", "buzz first")
		return
	}
	g := r.pendingGuess(d.Guess)
	if g == nil {
		r.sendError(c, "unknown-guess", "no guess left named "+d.Guess)
		return
	}
	correct := matches(g, d.Value, r.rules.fuzziness)
	slog.Info("answer submitted", "player", p.name, "guess", g.Label, "value", d.Value, "correct", correct)
	if r.loaded.Load().control == "auto" {
		var found []*pack.Guess
		if correct {
			found = []*pack.Guess{g}
		}
		r.resolveAnswer(found, false)
		return
	}
	// With a gamemaster, the computed verdict is only a suggestion: control validates.
	r.holderAnswered = true
	r.sendToControls(NewMessage("answer-submitted", submission(p, g, d.Value, correct)))
}

// simultaneousAnswer scores an answer right away but keeps the points hidden until the track ends,
// so players cannot tell who found it from the scores.
func (r *Room) simultaneousAnswer(c *Client, label, value string, at time.Time) {
	p := c.player
	u := unit(p)
	switch {
	case !r.mayPlay(u):
		r.sendError(c, "not-allowed", refusals["not-allowed"])
		return
	case r.locked(u):
		r.sendError(c, "locked", refusals["locked"])
		return
	}
	g := r.unansweredGuess(u, label)
	switch {
	// The team answered already, often a teammate first: in a team of nine, phones send at once.
	case g == nil && p.team != nil && r.answeredBy(u, label):
		r.sendError(c, "team-answered", "your team already answered "+label)
		return
	case g == nil:
		r.sendError(c, "unknown-guess", "no guess left to answer named "+label)
		return
	}
	if r.answered[g.Label] == nil {
		r.answered[g.Label] = map[any]bool{}
		r.answerTries[g.Label] = map[any]int{}
	}
	r.answerTries[g.Label][u]++
	tries := r.answerTries[g.Label][u]

	correct := matches(g, value, r.rules.fuzziness)
	points := r.pointsFor(u, g, correct, at.Sub(r.trackStart)-r.paused)
	final := correct || tries >= r.rules.attempts
	switch {
	case correct:
		r.found[g.Label] = true
	case !final:
		r.lock(u)
	}
	r.answered[g.Label][u] = final
	r.pendingPoints = append(r.pendingPoints, scored{u, points})
	if loss := r.ownerLoss(u, correct, points); loss != 0 {
		r.pendingPoints = append(r.pendingPoints, scored{r.owner, -loss})
	}
	slog.Info("answer submitted", "player", p.name, "guess", g.Label, "value", value, "correct", correct, "points", points)

	hidden := map[string]any{"name": p.name, "guess": g.Label, "correct": correct, "points": points}
	if p.team != nil {
		hidden["team"] = p.team.name
	}
	r.hiddenResults = append(r.hiddenResults, hidden)

	result := submission(p, g, value, correct)
	result["points"] = points
	result["final"] = final
	result["remaining"] = 0
	if !final {
		result["remaining"] = r.rules.attempts - tries
	}
	msg := NewMessage("answer-result", result)
	for cl := range r.clients {
		if cl.role == RoleControl || cl.player != nil && unit(cl.player) == u {
			r.send(cl, msg)
		}
	}
	if !final {
		return
	}
	answered := map[string]any{"name": p.name, "guess": g.Label}
	if p.team != nil {
		answered["team"] = p.team.name
	}
	r.broadcast(NewMessage("answered", answered))

	if r.allAnswered() {
		r.endTrack("answered")
	}
}

func submission(p *player, g *pack.Guess, value string, correct bool) map[string]any {
	s := map[string]any{"name": p.name, "guess": g.Label, "value": value, "correct": correct}
	if p.team != nil {
		s["team"] = p.team.name
	}
	return s
}

// unansweredGuess returns the guess with that label, or the first one, that unit u has not answered yet.
func (r *Room) unansweredGuess(u any, label string) *pack.Guess {
	guesses := r.track().Guesses
	for i := range guesses {
		if (label == "" || guesses[i].Label == label) && !r.answered[guesses[i].Label][u] {
			return &guesses[i]
		}
	}
	return nil
}

// answeredBy reports whether unit u answered the guess named label, or any guess when label is empty.
func (r *Room) answeredBy(u any, label string) bool {
	for l, by := range r.answered {
		if (label == "" || l == label) && by[u] {
			return true
		}
	}
	return false
}

// allAnswered reports whether every connected team or player in play has answered every guess.
func (r *Room) allAnswered() bool {
	units := r.playingUnits()
	for _, g := range r.track().Guesses {
		for _, u := range units {
			if !r.answered[g.Label][u] {
				return false
			}
		}
	}
	return true
}

func (r *Room) sendToControls(m Message) {
	for c := range r.clients {
		if c.role == RoleControl {
			r.send(c, m)
		}
	}
}
