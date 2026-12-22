"""Reading captures: stored-book detection, NBA labels and gzip files cut off by a crash.
Run from the project root: python -m unittest discover -s test"""
import gzip
import json
import tempfile
import unittest
from pathlib import Path

from mm.data import iter_frames, load_assets


class DataTest(unittest.TestCase):
    def test_reads_a_gzip_capture_cut_off_by_a_crash(self):
        lines = [json.dumps({'kind': 'frame', 'frame_seq': i + 1, 'raw': 'x' * (i % 50)}) for i in range(2000)]
        whole = gzip.compress(('\n'.join(lines) + '\n').encode())
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / 'frames.jsonl.gz').write_bytes(whole[:int(len(whole) * 0.6)])
            read = list(iter_frames(d))
            self.assertTrue(100 < len(read) < 2000)
            self.assertEqual(read, [json.loads(line) for line in lines[:len(read)]])
            (Path(d) / 'frames.jsonl.gz').write_bytes(whole)
            self.assertEqual(len(list(iter_frames(d))), 2000)

    def test_stored_book_flag_with_fallback_to_yes_for_old_captures(self):
        manifest = {'matches': [
            {'title': 'Bulls vs. Hornets', 'slug': 'nba-chi-cha-2026-12-23', 'start_time': '2026-12-24T00:00:00Z',
             'markets': [{'id': '1', 'condition_id': 'c1', 'question': 'Bulls vs. Hornets', 'assets': [
                 {'asset_id': 'b', 'outcome': 'Bulls', 'book': True},
                 {'asset_id': 'h', 'outcome': 'Hornets', 'book': False}]}]},
            {'title': 'A vs. B', 'slug': 'epl-a-b-2026-12-20', 'start_time': '2026-12-20T15:00:00Z',
             'markets': [{'id': '2', 'condition_id': 'c2', 'question': 'Will A win on 2026-12-20?', 'assets': [
                 {'asset_id': 'y', 'outcome': 'Yes'}, {'asset_id': 'n', 'outcome': 'No'}]}]},
        ]}
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / 'markets.json').write_text(json.dumps(manifest), encoding='utf8')
            assets = load_assets(d)
        self.assertEqual({k for k, a in assets.items() if a.book}, {'b', 'y'})
        self.assertEqual(assets['b'].label, 'Bulls win (Bulls vs. Hornets)')
        self.assertEqual(assets['y'].label, 'A win')


if __name__ == '__main__':
    unittest.main()
