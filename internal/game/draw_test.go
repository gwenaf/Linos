package game

import (
	"reflect"
	"testing"
)

type teamDraw struct {
	Teams []struct {
		Team    string   `json:"team"`
		Captain string   `json:"captain"`
		Members []string `json:"members"`
		Score   int      `json:"score"`
	} `json:"teams"`
	Fair   bool `json:"fair"`
	Jokers int  `json:"jokers"`
}

// A solo round, then a round that draws two fair teams: the two best players are captains, the
// others level the teams out, and each team starts with the average of its members. The teams last
// that round: each player then finds their own points again, plus what their team gained.
func TestFairTeamDraw(t *testing.T) {
	m := basicManifest(3)
	m["rules"] = obj{"jokers": obj{"double": 1}}
	m["rounds"] = list{
		obj{"name": "Solo", "selection": "sequence", "tracks": list{"t1"}},
		obj{"name": "Teams", "selection": "sequence", "tracks": list{"t2"}, "draw": obj{"teams": 2, "fair": true}, "eliminate": 1},
		obj{"name": "After", "selection": "sequence", "tracks": list{"t3"}},
	}
	r := newRoom(t, m)
	scores := map[string]int{"a": 100, "b": 80, "c": 40, "d": 20, "e": 0}
	var players []*testClient
	for _, name := range []string{"a", "b", "c", "d", "e"} {
		players = append(players, newPlayer(t, r, name))
	}
	// Teams of before the draw are replaced: e's score is then its team's.
	send(r, players[4], "join-team", obj{"team": "old"})
	ctrl, host := startGameWith(t, r, obj{"pack": "basic"}, players...)
	for name, score := range scores {
		send(r, ctrl, "score-adjust", obj{"name": name, "delta": score})
	}
	send(r, ctrl, "skip", nil)

	var d teamDraw
	expect(t, ctrl, "team-draw", &d)
	if !d.Fair || d.Jokers != 1 || len(d.Teams) != 2 {
		t.Fatalf("team-draw = %+v, want two fair teams with their jokers", d)
	}
	// a and b lead; c joins the weaker captain b, d evens the sizes with a, e goes to a (totals tied).
	if a := d.Teams[0]; a.Team != "Team a" || a.Captain != "a" || !reflect.DeepEqual(a.Members, []string{"d", "e"}) || a.Score != 40 {
		t.Fatalf("first team = %+v, want Team a with d and e, starting at 120/3", a)
	}
	if b := d.Teams[1]; b.Team != "Team b" || b.Captain != "b" || !reflect.DeepEqual(b.Members, []string{"c"}) || b.Score != 60 {
		t.Fatalf("second team = %+v, want Team b with c, starting at 120/2", b)
	}

	// Players learn their team during the game, and the round is announced with what explains it.
	lobby := awaitLobby(t, players[2], teamsAre("Team a", "Team b"))
	for _, p := range lobby.Players {
		if want := map[string]string{"a": "Team a", "b": "Team b", "c": "Team b", "d": "Team a", "e": "Team a"}[p.Name]; p.Team != want {
			t.Fatalf("%s is in %q, want %q", p.Name, p.Team, want)
		}
		if p.Captain != (p.Name == "a" || p.Name == "b") {
			t.Fatalf("captain of %s = %v", p.Name, p.Captain)
		}
	}
	var rs struct {
		Teams bool `json:"teams"`
		Round struct {
			Tracks []string `json:"tracks"`
			Draw   *struct{ Teams int }
		} `json:"round"`
		Themes []struct{ ID string } `json:"themes"`
	}
	expect(t, players[2], "round-start", &rs)
	if !rs.Teams || rs.Round.Draw == nil || rs.Round.Draw.Teams != 2 || len(rs.Round.Tracks) != 0 || len(rs.Themes) != 1 {
		t.Fatalf("round-start = %+v, want teams, the draw, the themes and no track id", rs)
	}

	// The team has its own joker, and points now go to the team.
	send(r, players[0], "use-joker", obj{"type": "double"})
	expect(t, ctrl, "joker-used", nil)
	send(r, ctrl, "skip", nil)
	expect(t, host, "track-start", nil)
	send(r, ctrl, "score-adjust", obj{"team": "Team a", "delta": 30})
	send(r, ctrl, "skip", nil)

	// The round is over: Team b, behind, is out, and so are its players once the teams split.
	var split struct {
		Results []result
		Units   []unitMsg
		Jokers  map[string]int
	}
	expect(t, players[1], "team-split", &split)
	want := []result{{Name: "a", Score: 130}, {Name: "b", Score: 80}, {Name: "d", Score: 50}, {Name: "c", Score: 40}, {Name: "e", Score: 30}}
	if !reflect.DeepEqual(split.Results, want) {
		t.Fatalf("results = %+v, want %+v", split.Results, want)
	}
	if len(split.Units) != 2 || split.Units[0].Name != "b" || split.Units[1].Name != "c" {
		t.Fatalf("eliminated = %+v, want b and c", split.Units)
	}
	// The joker a played for the team is not counted against a.
	if !reflect.DeepEqual(split.Jokers, map[string]int{"a": 1, "b": 1, "c": 1, "d": 1, "e": 1}) {
		t.Fatalf("jokers = %v", split.Jokers)
	}
	awaitLobby(t, players[1], teamsAre())
	var rs2 struct{ Teams bool }
	expect(t, players[1], "round-start", &rs2)
	if rs2.Teams {
		t.Fatal("the next round is announced with teams")
	}
	send(r, ctrl, "end-game", nil)
	var end gameEnd
	expect(t, ctrl, "game-end", &end)
	if !reflect.DeepEqual(end.Results, want) {
		t.Fatalf("results = %+v, want %+v", end.Results, want)
	}
}

// A random draw asks for more teams than players: one team each, their own captain.
func TestRandomTeamDraw(t *testing.T) {
	m := basicManifest(1)
	m["rounds"] = list{obj{"name": "Teams", "selection": "sequence", "tracks": list{"t1"}, "draw": obj{"teams": 3}}}
	r := newRoom(t, m)
	ctrl, _ := launch(t, r, obj{"pack": "basic"}, newPlayer(t, r, "a"), newPlayer(t, r, "b"))

	var d teamDraw
	expect(t, ctrl, "team-draw", &d)
	if d.Fair || len(d.Teams) != 2 {
		t.Fatalf("team-draw = %+v, want two teams drawn at random", d)
	}
	for _, team := range d.Teams {
		if team.Team != "Team "+team.Captain || len(team.Members) != 0 || team.Score != 0 {
			t.Fatalf("team = %+v, want a captain alone at 0", team)
		}
	}
}

// One player: nothing to draw, the round is played solo.
func TestTeamDrawNeedsTwoPlayers(t *testing.T) {
	m := basicManifest(1)
	m["rounds"] = list{obj{"name": "Teams", "selection": "sequence", "tracks": list{"t1"}, "draw": obj{"teams": 2}}}
	r := newRoom(t, m)
	startGame(t, r, newPlayer(t, r, "a"))

	if _, s := rejoin(t, r, RoleControl, nil); len(s.Lobby.Teams) != 0 {
		t.Fatalf("teams = %v, want none", s.Lobby.Teams)
	}
}
