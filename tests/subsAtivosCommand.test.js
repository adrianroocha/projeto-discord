jest.mock('../src/config', () => ({
  guildId: 'guild-1',
}));

jest.mock('../src/database/kickAccountsRepository', () => ({
  listDistinctDiscordIds: jest.fn(),
}));

jest.mock('../src/database/manualSubGrantsRepository', () => ({
  listDistinctDiscordIds: jest.fn(),
}));

jest.mock('../src/services/subscriberEligibilityService', () => ({
  getEligibility: jest.fn(),
}));

const { PermissionFlagsBits, MessageFlags } = require('discord.js');
const kickAccountsRepository = require('../src/database/kickAccountsRepository');
const manualSubGrantsRepository = require('../src/database/manualSubGrantsRepository');
const eligibilityService = require('../src/services/subscriberEligibilityService');
const command = require('../src/commands/subsAtivos');

function makeMember(id, displayName = `Membro ${id}`) {
  return {
    id,
    displayName,
    user: { username: displayName },
  };
}

function makeEligibility(kickActive, manualActive) {
  return {
    eligible: kickActive || manualActive,
    sources: {
      kick: { active: kickActive },
      manual: { active: manualActive },
    },
  };
}

function makeInteraction({ page = null, isAdmin = true, fetchMember } = {}) {
  return {
    inGuild: () => true,
    guildId: 'guild-1',
    memberPermissions: {
      has: (permission) => isAdmin && permission === PermissionFlagsBits.Administrator,
    },
    options: {
      getInteger: jest.fn().mockReturnValue(page),
    },
    guild: {
      members: {
        fetch: jest.fn(fetchMember || (async (id) => makeMember(id))),
      },
    },
    reply: jest.fn().mockResolvedValue(undefined),
    deferReply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
  };
}

function getEditedContent(interaction) {
  const response = interaction.editReply.mock.calls[0][0];
  return typeof response === 'string' ? response : response.content;
}

describe('/subs-ativos command', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue([]);
    manualSubGrantsRepository.listDistinctDiscordIds.mockReturnValue([]);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(false, false));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('schema restringe a Administrator e aceita página opcional', () => {
    const schema = command.data.toJSON();
    const pageOption = schema.options.find((option) => option.name === 'pagina');

    expect(schema.default_member_permissions).toBe(String(PermissionFlagsBits.Administrator));
    expect(pageOption.required).toBe(false);
    expect(pageOption.min_value).toBe(1);
  });

  test('lista fontes Kick, Manual e Kick + Manual com o mesmo nowMs', async () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(123456);
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(['kick-only', 'both']);
    manualSubGrantsRepository.listDistinctDiscordIds.mockReturnValue(['manual-only', 'both']);
    eligibilityService.getEligibility.mockImplementation((id) => {
      if (id === 'kick-only') return makeEligibility(true, false);
      if (id === 'manual-only') return makeEligibility(false, true);
      if (id === 'both') return makeEligibility(true, true);
      return makeEligibility(false, false);
    });

    const interaction = makeInteraction();
    await command.execute(interaction);

    const content = getEditedContent(interaction);
    expect(content).toContain('<@both> — Kick + Manual');
    expect(content).toContain('<@kick-only> — Kick');
    expect(content).toContain('<@manual-only> — Manual');
    expect(content).toContain('Membros com SUB ativa: 3');
    expect(nowSpy).toHaveBeenCalledTimes(1);
    expect(eligibilityService.getEligibility).toHaveBeenCalledWith('both', 123456);
    expect(eligibilityService.getEligibility).toHaveBeenCalledWith('kick-only', 123456);
    expect(eligibilityService.getEligibility).toHaveBeenCalledWith('manual-only', 123456);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  });

  test('omite registros históricos expirados ou revogados segundo o serviço central', async () => {
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(['expired-kick']);
    manualSubGrantsRepository.listDistinctDiscordIds.mockReturnValue(['revoked-manual']);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(false, false));

    const interaction = makeInteraction();
    await command.execute(interaction);

    expect(interaction.guild.members.fetch).not.toHaveBeenCalled();
    expect(getEditedContent(interaction)).toContain(
      'Nenhum membro com elegibilidade SUB ativa foi localizado no servidor.',
    );
    expect(eligibilityService.getEligibility).toHaveBeenCalledTimes(2);
  });

  test('remove IDs duplicados entre as fontes antes de calcular elegibilidade', async () => {
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(['duplicate']);
    manualSubGrantsRepository.listDistinctDiscordIds.mockReturnValue(['duplicate']);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(true, false));

    const interaction = makeInteraction();
    await command.execute(interaction);

    expect(eligibilityService.getEligibility).toHaveBeenCalledTimes(1);
    expect(interaction.guild.members.fetch).toHaveBeenCalledTimes(1);
    expect(getEditedContent(interaction)).toContain('Membros com SUB ativa: 1');
  });

  test('omite membro que saiu do servidor e continua listando os demais', async () => {
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(['left', 'present']);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(true, false));
    const interaction = makeInteraction({
      fetchMember: jest.fn(async (id) => {
        if (id === 'left') {
          const error = new Error('Unknown Member');
          error.code = 10007;
          throw error;
        }
        return makeMember(id);
      }),
    });

    await command.execute(interaction);

    const content = getEditedContent(interaction);
    expect(content).toContain('<@present> — Kick');
    expect(content).not.toContain('<@left>');
    expect(content).toContain('Não localizados no servidor: 1');
  });

  test('continua após falha isolada ao carregar membro e informa resultado incompleto', async () => {
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(['failed-fetch', 'present']);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(false, true));
    const interaction = makeInteraction({
      fetchMember: jest.fn(async (id) => {
        if (id === 'failed-fetch') {
          throw new Error('temporarily unavailable');
        }
        return makeMember(id);
      }),
    });

    await command.execute(interaction);

    const content = getEditedContent(interaction);
    expect(content).toContain('<@present> — Manual');
    expect(content).toContain('Não foi possível carregar 1 membro(s)');
  });

  test('informa claramente quando não há membros elegíveis', async () => {
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(['inactive']);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(false, false));

    const interaction = makeInteraction();
    await command.execute(interaction);

    expect(getEditedContent(interaction)).toContain(
      'Nenhum membro com elegibilidade SUB ativa foi localizado no servidor.',
    );
    expect(interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  test.each([
    ['zero', 0],
    ['negativo', -1],
    ['não inteiro', 1.5],
    ['tipo inválido', '2'],
    ['número inválido', Number.NaN],
  ])('rejeita página %s sem iniciar a consulta', async (_label, page) => {
    const interaction = makeInteraction({ page });

    await command.execute(interaction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'O número da página deve ser um inteiro maior ou igual a 1.',
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(kickAccountsRepository.listDistinctDiscordIds).not.toHaveBeenCalled();
    expect(manualSubGrantsRepository.listDistinctDiscordIds).not.toHaveBeenCalled();
  });

  test('preserva a resposta para página positiva acima do total', async () => {
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(['eligible']);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(true, false));

    const interaction = makeInteraction({ page: 2 });
    await command.execute(interaction);

    expect(getEditedContent(interaction)).toContain('Página 2 indisponível.');
    expect(getEditedContent(interaction)).toContain('1 membro(s) em 1 página(s)');
  });

  test('página requisitada respeita 2.000 caracteres e informa total e navegação', async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `member-${String(index).padStart(3, '0')}`);
    kickAccountsRepository.listDistinctDiscordIds.mockReturnValue(ids);
    eligibilityService.getEligibility.mockReturnValue(makeEligibility(true, false));

    const makePageInteraction = (page) =>
      makeInteraction({
        page,
        fetchMember: jest.fn(async (id) =>
          makeMember(id, `Membro ${id} ${'x'.repeat(20)}`),
        ),
      });

    const firstPageInteraction = makePageInteraction(1);
    await command.execute(firstPageInteraction);
    const firstPageResponse = firstPageInteraction.editReply.mock.calls[0][0];
    const firstPageContent = firstPageResponse.content;
    const pageCount = Number(firstPageContent.match(/Página 1 de (\d+)/)[1]);

    expect(firstPageContent.length).toBeLessThanOrEqual(2000);
    expect(firstPageContent).toContain('Membros com SUB ativa: 60');
    expect(firstPageContent).toContain('Para consultar outra página');
    expect(pageCount).toBeGreaterThan(1);

    const secondPageInteraction = makePageInteraction(2);
    await command.execute(secondPageInteraction);
    const secondPageContent = secondPageInteraction.editReply.mock.calls[0][0].content;

    expect(secondPageContent.length).toBeLessThanOrEqual(2000);
    expect(secondPageContent).toContain(`Página 2 de ${pageCount}`);
    const firstPageIds = [...firstPageContent.matchAll(/<@([^>]+)>/g)].map((match) => match[1]);
    const secondPageIds = [...secondPageContent.matchAll(/<@([^>]+)>/g)].map((match) => match[1]);
    expect(firstPageIds.some((id) => secondPageIds.includes(id))).toBe(false);
  });

  test('bloqueia usuário sem Administrator', async () => {
    const interaction = makeInteraction({ isAdmin: false });

    await command.execute(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(kickAccountsRepository.listDistinctDiscordIds).not.toHaveBeenCalled();
    expect(manualSubGrantsRepository.listDistinctDiscordIds).not.toHaveBeenCalled();
  });
});
