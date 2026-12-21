"""Matplotlib style and chart helpers for the notebooks.

Colors are fixed by role, never cycled: series 1-3 come from a colorblind-validated categorical palette
(blue, orange, aqua); buys are always blue and sells always orange.
"""
from __future__ import annotations

import matplotlib.dates as mdates
import matplotlib.pyplot as plt
import pandas as pd

BLUE, ORANGE, AQUA = '#257de0', '#f47230', '#00b894'
TEXT, TEXT_2, GRID, SURFACE = '#191919', '#666666', '#e6e6e6', '#ffffff'
NEUTRAL = '#9c9c9c'
SIDE_COLORS = {'BUY': BLUE, 'SELL': ORANGE}


def apply_style() -> None:
    plt.rcParams.update({
        'figure.facecolor': SURFACE, 'axes.facecolor': SURFACE, 'savefig.facecolor': SURFACE,
        'figure.figsize': (11, 4.2), 'figure.dpi': 110,
        'axes.edgecolor': GRID, 'axes.labelcolor': TEXT_2, 'axes.titlecolor': TEXT, 'axes.titlesize': 12,
        'axes.titleweight': 'bold', 'axes.titlelocation': 'left', 'axes.labelsize': 10,
        'axes.spines.top': False, 'axes.spines.right': False, 'axes.grid': True, 'axes.axisbelow': True,
        'grid.color': GRID, 'grid.linewidth': 0.8,
        'xtick.color': TEXT_2, 'ytick.color': TEXT_2, 'xtick.labelsize': 9, 'ytick.labelsize': 9,
        'lines.linewidth': 2, 'legend.frameon': False, 'legend.fontsize': 9, 'text.color': TEXT,
        'axes.prop_cycle': plt.cycler(color=[BLUE, ORANGE, AQUA]),
    })


def time_axis(ax, fmt: str = '%H:%M') -> None:
    """UTC clock-time x axis."""
    ax.xaxis.set_major_formatter(mdates.DateFormatter(fmt, tz='UTC'))
    ax.set_xlabel('time (UTC)')


def mark_time(ax, when, label: str, top: bool = True) -> None:
    """Dashed vertical marker with a small label at the top (or bottom) of the plot, e.g. a kickoff."""
    when = pd.Timestamp(when)
    ax.axvline(when, color=NEUTRAL, linewidth=1, linestyle='--', zorder=0)
    ax.annotate(label, (when, 1 if top else 0), xycoords=('data', 'axes fraction'), xytext=(4, -2 if top else 2),
                textcoords='offset points', va='top' if top else 'bottom', fontsize=8, color=TEXT_2,
                bbox={'facecolor': SURFACE, 'edgecolor': 'none', 'pad': 1})


def shade_gaps(ax, capture, label: str = 'no data') -> None:
    """Grey band over each data gap of the capture (see Capture.gaps), labelled at the top."""
    for start, end in capture.gap_times():
        ax.axvspan(start, end, color=GRID, alpha=0.7, zorder=0, linewidth=0)
        if label:
            ax.annotate(label, (start + (end - start) / 2, 1), xycoords=('data', 'axes fraction'), xytext=(0, -2),
                        textcoords='offset points', ha='center', va='top', fontsize=8, color=TEXT_2)


def market_view(result, market: str, kickoff: str | None = None, window=None):
    """Price chart of one market (best bid, best ask, our fills) above its position chart, sharing the time axis.

    market is a label from result.markets['market']; pass kickoff (start_time) when the label is ambiguous.
    window is an optional (start, end) pair of UTC timestamps to zoom in.
    """
    rows = result.markets[(result.markets['market'] == market) &
                          ((result.markets['kickoff'] == kickoff) if kickoff else True)]
    if len(rows) != 1:
        raise ValueError(f'{len(rows)} markets match {market!r}; pass kickoff to choose one')
    asset_id, kickoff = rows.iloc[0]['asset_id'], rows.iloc[0]['kickoff']
    tops = result.tops[result.tops['asset_id'] == asset_id]
    fills = result.fills[result.fills['asset_id'] == asset_id]
    if window is not None:
        start, end = (pd.Timestamp(x) for x in window)
        tops = tops[(tops['time'] >= start) & (tops['time'] <= end)]
        fills = fills[(fills['time'] >= start) & (fills['time'] <= end)]
    fig, (price_ax, inv_ax) = plt.subplots(2, 1, figsize=(11, 6.2), sharex=True, height_ratios=[2.2, 1],
                                           layout='constrained')
    price_ax.step(tops['time'], tops['best_bid'], where='post', color=BLUE, linewidth=1.5, label='best bid')
    price_ax.step(tops['time'], tops['best_ask'], where='post', color=ORANGE, linewidth=1.5, label='best ask')
    for side, marker, name in (('BUY', '^', 'we buy (bid filled)'), ('SELL', 'v', 'we sell (ask filled)')):
        f = fills[fills['side'] == side]
        price_ax.scatter(f['time'], f['price'], s=70, marker=marker, color=SIDE_COLORS[side], edgecolor=SURFACE,
                         linewidth=1.5, zorder=3, label=name)
    price_ax.set_ylabel('price (Yes)')
    price_ax.set_title(f'{market}: best quotes and our fills')
    fig.legend(*price_ax.get_legend_handles_labels(), loc='outside lower center', ncols=4)
    inventory = pd.concat([pd.Series([0.0], index=[tops['time'].min()]),
                           fills.set_index('time')['inventory_after']]).sort_index()
    inventory = pd.concat([inventory, pd.Series([inventory.iloc[-1]], index=[tops['time'].max()])])
    inv_ax.step(inventory.index, inventory.to_numpy(), where='post', color=AQUA)
    inv_ax.axhline(0, color=NEUTRAL, linewidth=1)
    inv_ax.set_ylabel('position (shares)')
    inv_ax.set_title('Our position', fontsize=10)
    ko = pd.Timestamp(kickoff)
    if tops['time'].min() <= ko <= tops['time'].max():
        for ax in (price_ax, inv_ax):
            mark_time(ax, ko, 'kickoff' if ax is price_ax else '')
    time_axis(inv_ax)
    return fig
