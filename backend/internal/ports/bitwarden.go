package ports

import "context"

type BitwardenItemReader interface {
	ReadItem(ctx context.Context, id string) ([]byte, error)
}
