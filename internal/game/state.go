package game

import (
	"log/slog"
	"slices"
	"time"
)

const (
	stateLobby          = "lobby"
	stateReady          = "ready"
	stateInProgress     = "in-progress"
	statePaused         = "paused"
	stateTechnicalPause = "technical-pause"
)

// startGame launches the game once every connected player is ready; the gamemaster may force it before.
func (r *Room) startGame(c *Client, m Message) {
	var d struct {
		Force bool `json:"force"`
	}
	if !r.decode(c, m, &d) {
		return
	}
	if r.state != stateReady && !d.Force {
		r.sendError(c, "not-ready", "every connected player must be ready")
		return
	}
	if r.loaded.Load() == nil {
		r.sendError(c, "no-pack", "configure a pack first")
		return
	}
	if !r.hostConnected() {
		r.sendError(c, "no-host", "open the host screen first")
		return
	}
	playlist := r.buildPlaylist()
	if len(playlist) == 0 {
		r.sendError(c, "empty-playlist", "the rounds select no track")
		return
	}
	for _, t := range r.teams {
		t.score = 0
	}
	for _, p := range r.players {
		p.score, p.late = 0, false
		if p.client == nil {
			r.tolerated[p] = true
		}
	}
	r.eliminated, r.tiebreak = map[any]bool{}, nil
	r.jokersUsed = map[any]int{}
	r.jokerLimit = defaultRules.with(r.manifest().Rules).doubleJokers
	slog.Info("game started", "pack", r.loaded.Load().name, "tracks", len(playlist))
	r.state = stateInProgress
	r.playlist, r.current = playlist, -1
	r.broadcast(NewMessage("game-start", map[string]any{
		"title":   r.loaded.Load().pack.Manifest.Title,
		"control": r.loaded.Load().control,
		"tracks":  len(playlist),
		"jokers":  r.jokerLimit,
	}))
	r.nextTrack()
}

// freeze leaves in-progress: pending buzzes are discarded, the holder keeps the hand and the clock stops.
func (r *Room) freeze(state string) {
	slog.Info("game paused", "state", state)
	r.state = state
	r.turn = r.stamp()
	r.candidates = nil
	r.stopClock()
}

// resume continues without the players still disconnected; they are tolerated until they reconnect.
func (r *Room) resume() {
	if !r.hostConnected() {
		r.state = stateTechnicalPause
		r.broadcast(NewMessage("game-paused", r.pausedPayload()))
		return
	}
	for _, p := range r.players {
		if p.client == nil {
			r.tolerated[p] = true
		}
	}
	slog.Info("game resumed")
	r.state = stateInProgress
	r.startClock()
	r.broadcast(NewMessage("game-resumed", nil))
	switch {
	case r.holder != nil:
		// ponytail: the holder gets a full answer time again after a pause.
		r.armAnswerTimer(0)
	case r.buzzOpen:
		r.openBuzz()
	}
}

// connectionsChanged refreshes the lobby, or pauses and resumes a running game as the host or players come and go.
func (r *Room) connectionsChanged() {
	if slices.Contains(runningStates, r.state) {
		// Control follows who is connected during a game too.
		r.sendToControls(NewMessage("lobby-update", r.lobbyPayload()))
	}
	switch r.state {
	case stateLobby, stateReady:
		r.broadcastLobby()
	case stateInProgress, stateTechnicalPause:
		host, players := r.missing()
		r.armGrace()
		switch {
		case host || len(players) > 0:
			slog.Warn("technical pause", "hostMissing", host, "missingPlayers", players)
			if r.state == stateInProgress {
				r.freeze(stateTechnicalPause)
			}
			r.broadcast(NewMessage("game-paused", r.pausedPayload()))
		case r.state == stateTechnicalPause:
			r.resume()
		}
		// A captain away hands the pick to a connected teammate, and back on return.
		if r.trackState == trackPicking {
			r.broadcast(NewMessage("theme-pick-request", r.pickPayload()))
		}
	}
}

// armGrace checks the connections again once the players just gone have used up their grace.
func (r *Room) armGrace() {
	for _, p := range r.players {
		if p.name != "" && p.client == nil && time.Since(p.leftAt) < r.grace {
			time.AfterFunc(r.grace-time.Since(p.leftAt), func() { r.events <- event{kind: evGraceOver} })
		}
	}
}

func (r *Room) missing() (host bool, players []string) {
	players = []string{}
	if !r.loaded.Load().pauseOnLeave {
		return !r.hostConnected(), players
	}
	for _, p := range r.players {
		if p.name != "" && p.client == nil && !r.tolerated[p] && !p.late && (r.state == stateTechnicalPause || time.Since(p.leftAt) >= r.grace) {
			players = append(players, p.name)
		}
	}
	slices.Sort(players)
	return !r.hostConnected(), players
}

// pausedPayload describes the current pause: requested by control, or technical with who is missing.
func (r *Room) pausedPayload() map[string]any {
	if r.state == statePaused {
		return map[string]any{"reason": "control"}
	}
	host, players := r.missing()
	return map[string]any{"reason": "technical", "hostMissing": host, "missingPlayers": players}
}

// endGame publishes the results and returns everyone to the lobby, not ready.
func (r *Room) endGame(reason string) {
	r.splitTeams()
	slog.Info("game ended", "reason", reason, "results", r.results())
	r.broadcast(NewMessage("game-end", map[string]any{"reason": reason, "results": r.results()}))
	r.state = stateLobby
	r.turn = r.stamp()
	r.trackSeq = r.stamp()
	r.trackState = ""
	r.owner, r.tiebreak = nil, nil
	r.holder = nil
	r.candidates = nil
	r.buzzOpen = false
	r.tolerated = map[*player]bool{}
	for _, p := range r.players {
		p.ready = false
	}
	r.broadcastLobby()
}

func (r *Room) hostConnected() bool {
	for c := range r.clients {
		if c.role == RoleHost {
			return true
		}
	}
	return false
}
