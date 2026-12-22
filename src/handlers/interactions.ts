import type {
    ChatInputCommandInteraction,
    ButtonInteraction,
    ModalSubmitInteraction,
    StringSelectMenuInteraction,
    Interaction
} from 'discord.js';
import { MessageFlags } from 'discord.js';
import { PAGINATION } from '../config/constants.js';
import { searchContent, getDetails, getPosterUrl, getSeasons, getSeasonEpisodes } from '../services/tmdb.js';
import { searchTorrents, applyFiltersAndSort } from '../services/torrents.js';
import {
    createTypeSelectEmbed,
    createNoResultsEmbed,
    createSearchResultsEmbed,
    createLoadingEmbed,
    createNoTorrentsEmbed,
    createTorrentsEmbed,
    createErrorEmbed,
    createNotReleasedEmbed,
    createSeasonSelectEmbed,
    createEpisodeSelectEmbed,
    createCreditsEmbed,
    createHelpEmbed
} from '../utils/embeds.js';
import {
    createTypeSelectButtons,
    createSearchModal,
    createSearchResultsSelect,
    createSeasonSelect,
    createEpisodeSelect,
    createMagnetButtons,
    createPaginationButtons,
    createFilterRows
} from '../utils/components.js';
import { sessions } from '../utils/session.js';
import type { ContentType, TorrentResult, QualityBucket, SortMode } from '../types/index.js';

async function handleSearchCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
        embeds: [createTypeSelectEmbed()],
        components: [createTypeSelectButtons()]
    });
}

async function handleCreditsCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();
    await interaction.editReply({
        embeds: [createCreditsEmbed()]
    });
}

async function handleHelpCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
        embeds: [createHelpEmbed()]
    });
}

async function handleTypeButton(interaction: ButtonInteraction): Promise<void> {
    const type: ContentType = interaction.customId === 'type_movie' ? 'movie' : 'tv';
    await interaction.showModal(createSearchModal(type));
}

async function handleSearchModal(interaction: ModalSubmitInteraction): Promise<void> {
    const type = interaction.customId.replace('search_modal_', '') as ContentType;
    const query = interaction.fields.getTextInputValue('search_query');

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const results = await searchContent(query, type);

    if (results.length === 0) {
        await interaction.editReply({
            embeds: [createNoResultsEmbed(query, type)]
        });
        return;
    }

    await interaction.editReply({
        embeds: [createSearchResultsEmbed(query, results, type)],
        components: [createSearchResultsSelect(results, type)]
    });
}

async function handleContentSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    await interaction.deferUpdate();

    const [type, tmdbId] = interaction.values[0].split('_') as [ContentType, string];

    const details = await getDetails(tmdbId, type);
    const imdbId = details.external_ids?.imdb_id;
    const title = type === 'movie' ? details.title! : details.name!;
    const posterUrl = getPosterUrl(details.poster_path);

    if (!imdbId) {
        await interaction.editReply({
            embeds: [createErrorEmbed('Could not find IMDB ID for this title. Torrents may not be available.')],
            components: []
        });
        return;
    }

    if (type === 'tv') {
        const seasons = getSeasons(details);

        if (seasons.length === 0) {
            await interaction.editReply({
                embeds: [createErrorEmbed('No seasons found for this TV show.')],
                components: []
            });
            return;
        }

        sessions.setUserSession(interaction.user.id, {
            tmdbId,
            imdbId,
            title,
            posterUrl,
            type: 'tv',
            seasons,
        });

        await interaction.editReply({
            embeds: [createSeasonSelectEmbed(title, posterUrl, seasons.length)],
            components: [createSeasonSelect(seasons)]
        });
        return;
    }

    // For movies, check if released yet
    if (details.release_date) {
        const releaseDate = new Date(details.release_date);
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        if (releaseDate > today) {
            const formattedDate = releaseDate.toLocaleDateString('en-US', {
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            });
            await interaction.editReply({
                embeds: [createNotReleasedEmbed(title, formattedDate, posterUrl)],
                components: []
            });
            return;
        }
    }

    // For movies, fetch torrents directly
    await interaction.editReply({
        embeds: [createLoadingEmbed(title, posterUrl)],
        components: []
    });

    const torrents = await searchTorrents(imdbId);

    await interaction.deleteReply();
    await sendPublicTorrentResults(interaction, title, torrents, posterUrl, false);
}

async function handleSeasonSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    await interaction.deferUpdate();

    const session = sessions.getUserSession(interaction.user.id);

    if (!session) {
        await interaction.followUp({
            content: 'Session expired. Please search again.',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    // Parse: season_<seasonNum>
    const seasonNumber = parseInt(interaction.values[0].split('_')[1], 10);

    // Fetch episode details with titles
    const episodes = await getSeasonEpisodes(session.tmdbId, seasonNumber);

    session.selectedSeason = seasonNumber;
    session.episodes = episodes;
    sessions.setUserSession(interaction.user.id, session);

    const episodeSelectRows = createEpisodeSelect(episodes, seasonNumber);

    await interaction.editReply({
        embeds: [createEpisodeSelectEmbed(session.title, seasonNumber, episodes, session.posterUrl)],
        components: episodeSelectRows
    });
}

async function handleEpisodeSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    await interaction.deferUpdate();

    const session = sessions.getUserSession(interaction.user.id);

    if (!session) {
        await interaction.followUp({
            content: 'Session expired. Please search again.',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    // Parse: episode_<seasonNum>_<episodeNum>
    const parts = interaction.values[0].split('_');
    const seasonNumber = parts[1];
    const episodeNumber = parts[2];

    // Find episode title
    const episode = session.episodes?.find(ep => ep.episode_number === parseInt(episodeNumber, 10));
    const episodeTitle = episode?.name ? ` "${episode.name}"` : '';

    const formattedTitle = `${session.title} S${seasonNumber.padStart(2, '0')}E${episodeNumber.padStart(2, '0')}${episodeTitle}`;

    await interaction.editReply({
        embeds: [createLoadingEmbed(formattedTitle, session.posterUrl)],
        components: []
    });

    const torrents = await searchTorrents(session.imdbId, seasonNumber, episodeNumber);

    await interaction.deleteReply();
    await sendPublicTorrentResults(interaction, formattedTitle, torrents, session.posterUrl, true);

    sessions.deleteUserSession(interaction.user.id);
}

async function sendPublicTorrentResults(
    interaction: ModalSubmitInteraction | StringSelectMenuInteraction,
    title: string,
    torrents: TorrentResult[],
    posterUrl: string | null,
    isTv: boolean,
): Promise<void> {
    if (torrents.length === 0) {
        await interaction.followUp({
            embeds: [createNoTorrentsEmbed(title, posterUrl)]
        });
        return;
    }

    const requestedBy = interaction.user.id;
    const quality: QualityBucket | 'all' = 'all';
    const sort: SortMode = 'seeders';
    const onlySeason = false;
    const view = applyFiltersAndSort(torrents, quality, sort, onlySeason);
    const pages = chunkArray(view, PAGINATION.ITEMS_PER_PAGE);
    const totalPages = Math.max(pages.length, 1);
    const currentPage = 0;

    sessions.setTorrentSession(requestedBy, {
        all: torrents,
        torrents: view,
        pages,
        currentPage,
        title,
        posterUrl,
        requestedBy,
        isTv,
        quality,
        sort,
        onlySeason,
    });

    const pageTorrents = pages[0] ?? [];
    const magnetButtonRows = createMagnetButtons(pageTorrents, currentPage, requestedBy);

    await interaction.followUp({
        embeds: [createTorrentsEmbed(title, view, currentPage, totalPages, view.length, posterUrl, requestedBy)],
        components: [
            ...createFilterRows(requestedBy, quality, sort, isTv, onlySeason),
            ...magnetButtonRows,
            createPaginationButtons(requestedBy, currentPage, totalPages)
        ]
    });
}

async function rerenderTorrentView(interaction: StringSelectMenuInteraction): Promise<void> {
    const visibleToUserId = interaction.customId.split('_').pop()!;
    if (interaction.user.id !== visibleToUserId) {
        await interaction.reply({
            content: 'Only the person who searched can change filters.',
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    await interaction.deferUpdate();
    const session = sessions.getTorrentSession(visibleToUserId);
    if (!session) {
        await interaction.followUp({
            content: 'Session expired. Please search again.',
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const value = interaction.values[0];
    if (interaction.customId.startsWith('filter_quality_')) {
        session.quality = value as QualityBucket | 'all';
    } else if (interaction.customId.startsWith('filter_sort_')) {
        if (value === 'toggle_season') session.onlySeason = !session.onlySeason;
        else session.sort = value as SortMode;
    }

    session.torrents = applyFiltersAndSort(session.all, session.quality, session.sort, session.onlySeason);
    session.pages = chunkArray(session.torrents, PAGINATION.ITEMS_PER_PAGE);
    session.currentPage = 0;
    const totalPages = Math.max(session.pages.length, 1);
    const pageTorrents = session.pages[0] ?? [];
    sessions.setTorrentSession(visibleToUserId, session);

    await interaction.editReply({
        embeds: [createTorrentsEmbed(
            session.title,
            session.torrents,
            session.currentPage,
            totalPages,
            session.torrents.length,
            session.posterUrl,
            session.requestedBy,
        )],
        components: [
            ...createFilterRows(visibleToUserId, session.quality, session.sort, session.isTv, session.onlySeason),
            ...createMagnetButtons(pageTorrents, session.currentPage, visibleToUserId),
            createPaginationButtons(visibleToUserId, session.currentPage, totalPages),
        ],
    });
}

async function handleMagnetButton(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const parts = interaction.customId.split('_');
    const index = parseInt(parts[1], 10);
    const page = parseInt(parts[2], 10);
    const visibleToUserId = parts[3];

    const session = sessions.getTorrentSession(visibleToUserId);

    if (!session) {
        await interaction.editReply({
            content: 'Session expired. Please search again.'
        });
        return;
    }

    const torrent = session.pages[page]?.[index];

    if (!torrent) {
        await interaction.editReply({
            content: 'Torrent not found.'
        });
        return;
    }

    // Build link to magnet page with full magnet URI
    const magnetParams = new URLSearchParams({
        magnet: torrent.magnetURI,
        title: torrent.title,
        q: torrent.quality,
        s: torrent.size,
        p: torrent.seeders.toString()
    });
    const magnetLink = `https://TorrFind.pages.dev/magnet.html?${magnetParams.toString()}`;

    const showQuality = torrent.quality && !/^(unknown|n\/a)$/i.test(torrent.quality);
    const qualityLine = showQuality ? `📊 Quality: \`${torrent.quality}\`\n` : '';
    await interaction.editReply({
        content: `**${torrent.title}**\n\n${qualityLine}👤 Seeders: \`${torrent.seeders}\`\n💾 Size: \`${torrent.size}\`\n🔗 Source: ${torrent.source}\n\n🧲 **[Get Magnet Link](${magnetLink})**`
    });
}

async function handlePaginationButton(interaction: ButtonInteraction): Promise<void> {
    const visibleToUserId = interaction.customId.split('_')[2];

    // Only allow the original user to paginate
    if (interaction.user.id !== visibleToUserId) {
        await interaction.reply({
            content: 'Only the person who searched can navigate pages.',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    await interaction.deferUpdate();

    const session = sessions.getTorrentSession(visibleToUserId);

    if (!session) {
        await interaction.followUp({
            content: 'Session expired. Please search again.',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    const direction = interaction.customId.includes('prev') ? -1 : 1;
    session.currentPage += direction;

    const totalPages = session.pages.length;
    const pageTorrents = session.pages[session.currentPage];

    const magnetButtonRows = createMagnetButtons(pageTorrents, session.currentPage, visibleToUserId);

    await interaction.editReply({
        embeds: [createTorrentsEmbed(
            session.title,
            session.torrents,
            session.currentPage,
            totalPages,
            session.torrents.length,
            session.posterUrl,
            session.requestedBy
        )],
        components: [
            ...createFilterRows(visibleToUserId, session.quality, session.sort, session.isTv, session.onlySeason),
            ...magnetButtonRows,
            createPaginationButtons(visibleToUserId, session.currentPage, totalPages)
        ]
    });
}

async function handleBackToSeasons(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferUpdate();

    const session = sessions.getUserSession(interaction.user.id);

    if (!session) {
        await interaction.followUp({
            content: 'Session expired. Please search again.',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    // Go back to season selection
    await interaction.editReply({
        embeds: [createSeasonSelectEmbed(session.title, session.posterUrl, session.seasons?.length || 0)],
        components: [createSeasonSelect(session.seasons || [])]
    });
}

function chunkArray<T>(array: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < array.length; i += size) {
        chunks.push(array.slice(i, i + size));
    }
    return chunks;
}

export async function handleInteraction(interaction: Interaction): Promise<void> {
    try {
        // Slash commands
        if (interaction.isChatInputCommand()) {
            if (interaction.commandName === 'search') {
                await handleSearchCommand(interaction);
            } else if (interaction.commandName === 'credits') {
                await handleCreditsCommand(interaction);
            } else if (interaction.commandName === 'help') {
                await handleHelpCommand(interaction);
            }
            return;
        }

        // Buttons
        if (interaction.isButton()) {
            const customId = interaction.customId;

            if (customId.startsWith('type_')) {
                await handleTypeButton(interaction);
            } else if (customId.startsWith('magnet_')) {
                await handleMagnetButton(interaction);
            } else if (customId.startsWith('page_')) {
                await handlePaginationButton(interaction);
            } else if (customId === 'back_to_seasons') {
                await handleBackToSeasons(interaction);
            }
            return;
        }

        // Modals
        if (interaction.isModalSubmit()) {
            const customId = interaction.customId;

            if (customId.startsWith('search_modal_')) {
                await handleSearchModal(interaction);
            }
            return;
        }

        // Select menus
        if (interaction.isStringSelectMenu()) {
            const customId = interaction.customId;

            if (customId === 'select_content') {
                await handleContentSelect(interaction);
            } else if (customId === 'select_season') {
                await handleSeasonSelect(interaction);
            } else if (customId.startsWith('select_episode')) {
                await handleEpisodeSelect(interaction);
            } else if (customId.startsWith('filter_quality_') || customId.startsWith('filter_sort_')) {
                await rerenderTorrentView(interaction);
            }
            return;
        }
    } catch (error) {
        console.error('Interaction error:', error);

        const errorEmbed = createErrorEmbed('An error occurred. Please try again.');

        try {
            if (interaction.isRepliable()) {
                if ('deferred' in interaction && (interaction.deferred || interaction.replied)) {
                    await interaction.editReply({ embeds: [errorEmbed], components: [] });
                } else {
                    await interaction.reply({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral });
                }
            }
        } catch (replyError) {
            console.error('Failed to send error response:', replyError);
        }
    }
}
