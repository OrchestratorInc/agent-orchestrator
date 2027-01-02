-- +goose Up
-- Where the branches a move is placing were, until its session runs here or
-- they are back.
CREATE TABLE move_placements (
    move_id      TEXT NOT NULL,
    repo         TEXT NOT NULL,
    branch       TEXT NOT NULL,
    tip          TEXT NOT NULL,
    was          TEXT NOT NULL,
    placed_order INTEGER NOT NULL,
    PRIMARY KEY (move_id, repo, branch)
);

-- +goose Down
DROP TABLE move_placements;
