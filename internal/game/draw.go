package game

import (
	"cmp"
	"log/slog"
	"math"
	mrand "math/rand/v2"
	"slices"

	"github.com/gwenaf/linos/internal/pack"
)

// drawTeams deals every named player into the teams a round asks for, replacing the teams in place.
// The first player of each team is its captain. With d.Fair the players are dealt from the best score
// down, each to the weakest of the smallest teams: the best become captains and the teams level out.
// Otherwise the deal is random. A team starts with the average score of its members, so a team with
// one player more has no head start; the players keep their own score, found again when the teams
// split. Fewer than two players: nothing to draw.
func (r *Room) drawTeams(d *pack.Draw) {
	var players []*player
	for _, p := range r.players {
		if p.name != "" {
			players = append(players, p)
		}
	}
	n := min(d.Teams, len(players))
	if n < 2 {
		return
	}
	// A player's strength is what they scored so far, or their team's score if they were in one.
	strength := map[*player]int{}
	for _, p := range players {
		strength[p] = unitScore(unit(p))
	}
	mrand.Shuffle(len(players), func(i, j int) { players[i], players[j] = players[j], players[i] })
	if d.Fair {
		slices.SortStableFunc(players, func(a, b *player) int { return cmp.Compare(strength[b], strength[a]) })
	}

	teams := make([]*team, n)
	totals := make([]int, n)
	members := make([][]string, n)
	for i, p := range players {
		k := i % n
		if d.Fair {
			for j := range n {
				if len(members[j]) < len(members[k]) || len(members[j]) == len(members[k]) && totals[j] < totals[k] {
					k = j
				}
			}
		}
		if teams[k] == nil {
			teams[k] = &team{name: "Team " + p.name, captain: p, drawn: true}
		}
		p.team, p.score = teams[k], strength[p]
		totals[k] += strength[p]
		members[k] = append(members[k], p.name)
	}
	payload := []map[string]any{}
	for k, t := range teams {
		t.start = int(math.Round(float64(totals[k]) / float64(len(members[k]))))
		t.score = t.start
		payload = append(payload, map[string]any{"team": t.name, "captain": t.captain.name, "members": members[k][1:], "score": t.score})
	}
	// The units of before are gone, with their eliminations. Teams have their own jokers.
	r.teams = teams
	r.eliminated = map[any]bool{}
	slog.Info("teams drawn", "teams", n, "players", len(players), "fair", d.Fair)
	r.broadcast(NewMessage("team-draw", map[string]any{"teams": payload, "fair": d.Fair, "jokers": r.jokerLimit}))
	r.broadcast(NewMessage("lobby-update", r.lobbyPayload()))
}

// splitTeams ends the teams of a draw, once their round is over: each player finds their own score
// again, plus what their team gained, and the eliminations and jokers of before the draw.
func (r *Room) splitTeams() {
	if !slices.ContainsFunc(r.teams, func(t *team) bool { return t.drawn }) {
		return
	}
	jokers := map[string]int{}
	for _, p := range r.players {
		if t := p.team; t != nil {
			p.score += t.score - t.start
			if r.eliminated[t] {
				r.eliminated[p] = true
			}
			p.team = nil
		}
		if p.name != "" {
			jokers[p.name] = max(r.jokerLimit-r.jokersUsed[p], 0)
		}
	}
	for _, t := range r.teams {
		delete(r.eliminated, t)
	}
	r.teams = nil
	slog.Info("teams split")
	r.broadcast(NewMessage("team-split", map[string]any{
		"results": r.results(), "units": unitPayloads(sortedUnits(r.eliminated)), "jokers": jokers,
	}))
	r.broadcast(NewMessage("lobby-update", r.lobbyPayload()))
}
