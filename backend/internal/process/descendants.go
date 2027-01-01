package process

import "slices"

func collectDescendants(rootPID int, children map[int][]int) []int {
	return collectDescendantsWithGuard(rootPID, children, nil)
}

func collectDescendantsWithGuard(rootPID int, children map[int][]int, allowChild func(parent, child int) bool) []int {
	if _, exists := children[rootPID]; !exists {
		return nil
	}
	seen := map[int]struct{}{rootPID: {}}
	queue := []int{rootPID}
	result := []int{rootPID}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, child := range children[cur] {
			if _, ok := seen[child]; ok {
				continue
			}
			if allowChild != nil && !allowChild(cur, child) {
				continue
			}
			seen[child] = struct{}{}
			result = append(result, child)
			queue = append(queue, child)
		}
	}
	slices.Sort(result)
	return result
}
