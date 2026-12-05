from controlplane.throughput import DecodeTrends


def test_trend_keeps_deployments_and_inactive_segments_separate():
    trends = DecodeTrends()
    trends.add("a", 100, 6, "stream")
    trends.add("a", 100.5, 7, "stream")
    trends.add("b", 101, 99, "stream")
    trends.add("a", 101.5, 80, "slots")  # Fresh stream wins.
    trends.idle("a")
    trends.add("a", 102, 9, "slots")
    trends.add("a", 108, 12, "slots")  # Gap without a reading.
    trends.add("a", 109, 0, "stream")
    assert trends.recent("a", 110) == [
        {"ts": 100.5, "rate": 7, "segment": 0},
        {"ts": 102, "rate": 9, "segment": 1},
        {"ts": 108, "rate": 12, "segment": 2},
    ]
    assert trends.recent("b", 110) == [{"ts": 101, "rate": 99, "segment": 0}]
    assert trends.recent("a", 163) == [{"ts": 108, "rate": 12, "segment": 2}]
    assert trends.recent("a", 169) == []
